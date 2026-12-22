/**
 * Opens the incident of an entity whose score reached its threshold, or adds
 * to the one that already concerns it. Run after rule grouping, on the
 * entities of the detections just stored; running it again changes nothing.
 *
 * Locks: the keys of the entity and of everything that makes its score,
 * sorted, then the incident (see grouping/store.ts). Two entities that share a
 * detection therefore never decide at the same time.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { db } from '../../../database/connection.js';
import { withIncidentActor } from '../../incidents/actor.js';
import { inheritedLabel, noteInheritedLabel } from '../../incidents/inherited-label.js';
import { describeRules, summarize } from '../grouping/aggregate.js';
import { attach, claim } from '../grouping/group.js';
import { riskKey } from '../grouping/key.js';
import {
  DETECTION_COLUMNS,
  giveKey,
  isActive,
  liveKeys,
  lockIncidents,
  lockName,
  lockNames,
  RetryTransaction,
  withRetries,
  type DetectionRow,
  type Scope,
  type Trx,
} from '../grouping/store.js';
import { highestSeverity, isMoreSevere } from '../grouping/thresholds.js';
import { listGroups, standings, type Standing } from './groups.js';
import {
  atLeast,
  databaseNow,
  entityHistory,
  entityId,
  factsId,
  loadHistory,
  loadKeyFacts,
  loadResets,
  ownKeys,
  scoredEntities,
  type EntityHistory,
  type EntityRef,
  type HistoryRow,
} from './history.js';
import { opensNow, scoreAt } from './score.js';
import { loadRiskSettings, scoredSince, shareSettingsLock } from './settings.js';
import type { Contribution } from './types.js';

export interface RiskOutcome {
  opened: string[];
  updated: string[];
  /** Entities whose evaluation threw. */
  failed: number;
  addresses: Map<string, Set<string>>;
}

/** The attacker first: what it opens, the user and the host then join. */
const ORDER = { ip: 0, user: 1, host: 2 } as const;
const MAX_LOCKS = 200;

/** A computation slower than this buys its entity a pause, twenty times as long. */
const SLOW_MS = 200;
const MAX_PAUSE_MS = 60_000;
/** Until when each slow entity of this process is left to the recovery job. */
const pausedUntil = new Map<string, number>();

export async function evaluateRisk(
  organizationId: string,
  detectionIds: string[],
  opts: { sweep?: boolean } = {}
): Promise<RiskOutcome> {
  const outcome: RiskOutcome = { opened: [], updated: [], failed: 0, addresses: new Map() };
  if (detectionIds.length === 0) return outcome;
  const settings = await loadRiskSettings(db, organizationId);
  if (!settings.entitiesSince && !settings.usersSince) return outcome;

  const rows = await db
    .selectFrom('detection_events')
    .select(['id', 'project_id', 'entities', 'time', 'severity'])
    .where('organization_id', '=', organizationId)
    .where('id', '=', sql<string>`ANY(${detectionIds}::uuid[])`)
    .where('category', '=', 'security')
    .where('grouping_state', 'is not', null)
    .where((eb) => eb.or([eb('grouping_key', 'is not', null), eb('incident_id', 'is not', null)]))
    .execute();

  const wanted = new Map<string, Wanted>();
  for (const row of rows) {
    for (const entity of scoredEntities(row.entities)) {
      const since = scoredSince(settings, entity.type);
      if (!since || new Date(row.time) <= since) continue;
      const id = factsId(row.project_id, entityId(entity));
      const known = wanted.get(id) ?? { projectId: row.project_id, entity, ids: [], urgent: false };
      known.ids.push(row.id);
      // A critical one opens at once, whatever the computation costs.
      known.urgent ||= row.severity === 'critical';
      wanted.set(id, known);
    }
  }
  if (wanted.size === 0) return outcome;

  const standingOf = standings(await listGroups(organizationId));
  const ordered = [...wanted.keys()]
    .sort((a, b) => ORDER[wanted.get(a)!.entity.type] - ORDER[wanted.get(b)!.entity.type] || (a < b ? -1 : 1))
    .map((id) => wanted.get(id)!);
  for (const { projectId, entity, ids, urgent } of ordered) {
    const standing = standingOf(entity.type, entity.value);
    if (standing.excluded) continue;
    try {
      const scope = { organizationId, projectId };
      const now = urgent || opts.sweep === true;
      await withRetries(() => evaluateEntity(scope, entity, ids, standing, outcome, now));
    } catch (error) {
      outcome.failed++;
      // The recovery job looks at recent detections again.
      console.error('[RiskScore] An entity was not evaluated:', error instanceof Error ? error.message : error);
    }
  }
  outcome.opened = [...new Set(outcome.opened)];
  outcome.updated = [...new Set(outcome.updated)].filter((id) => !outcome.opened.includes(id));
  return outcome;
}

interface Wanted {
  projectId: string | null;
  entity: EntityRef;
  /** Its detections among the ones just stored. */
  ids: string[];
  urgent: boolean;
}

async function read(
  executor: typeof db,
  scope: Scope,
  entity: EntityRef,
  since: Date
): Promise<{ history: EntityHistory; at: Date }> {
  const now = await databaseNow(executor);
  const rows = await loadHistory(executor, {
    organizationId: scope.organizationId,
    projectIds: [scope.projectId],
    entities: [entity],
    at: now,
  });
  const keys = await loadKeyFacts(executor, scope.organizationId, ownKeys(entity));
  const resets = await loadResets(executor, scope.organizationId, [entity]);
  return { history: entityHistory(scope.projectId, entity, rows, keys, resets, since), at: atLeast(now, rows) };
}

/** Keys rule grouping and the score could decide on at the same time as this entity. */
function locksOf(scope: Scope, history: EntityHistory): string[] {
  const keys = new Set(ownKeys(history.entity));
  for (const row of history.rows) {
    if (keys.size >= MAX_LOCKS) break;
    if (row.groupingKey) keys.add(row.groupingKey);
  }
  return [...keys].map((key) => lockName(scope, key));
}

/**
 * The ones the score may move into an incident: free, and grouped by this very
 * entity. What rule grouping keeps for somebody else (another attacker on the
 * same host) stays where it is, so that it opens and tells as it would without
 * the score.
 */
const freeRows = (trx: Trx, scope: Scope, entity: EntityRef, ids: string[]): Promise<DetectionRow[]> =>
  ids.length === 0
    ? Promise.resolve([])
    : trx
        .selectFrom('detection_events')
        .select(DETECTION_COLUMNS)
        .where('organization_id', '=', scope.organizationId)
        .where('id', '=', sql<string>`ANY(${ids}::uuid[])`)
        .where('incident_id', 'is', null)
        .where('primary_entity_type', '=', entity.type)
        .where('primary_entity_value', '=', entity.value)
        .orderBy('time')
        .execute();

async function ownIncident(executor: Trx | typeof db, scope: Scope, entity: EntityRef): Promise<string | null> {
  const key = riskKey(entity.type, entity.value);
  const found = (await liveKeys(executor, scope, [key])).get(key);
  return found?.incident_status && isActive(found.incident_status) ? found.incident_id : null;
}

/** Runs `fn` under the settings lock, with the date the type is scored since; null when it no longer is. */
function transaction<T>(scope: Scope, entity: EntityRef, fn: (trx: Trx, since: Date) => Promise<T>): Promise<T | null> {
  return withIncidentActor(db, { userId: null, reason: 'source_event' }, async (trx) => {
    await sql`SELECT set_config('lock_timeout', '20s', true)`.execute(trx);
    await shareSettingsLock(trx, scope.organizationId);
    const since = scoredSince(await loadRiskSettings(trx, scope.organizationId), entity.type);
    return since ? fn(trx, since) : null;
  });
}

async function evaluateEntity(
  scope: Scope,
  entity: EntityRef,
  ids: string[],
  standing: Standing,
  outcome: RiskOutcome,
  now: boolean
): Promise<void> {
  let step: Decision | null;
  if (await ownIncident(db, scope, entity)) {
    // Its score already has an incident open: what is new joins it, without computing anything.
    step = await join(scope, entity, ids);
  } else {
    const settings = await loadRiskSettings(db, scope.organizationId);
    const since = scoredSince(settings, entity.type);
    if (!since) return;
    const name = `${scope.organizationId}|${factsId(scope.projectId, entityId(entity))}`;
    if (!now && (pausedUntil.get(name) ?? 0) > Date.now()) return;
    // Without locks first: most entities are far from their threshold.
    const started = Date.now();
    const first = await read(db, scope, entity, since);
    const took = Date.now() - started;
    if (took > SLOW_MS) pausedUntil.set(name, Date.now() + Math.min(MAX_PAUSE_MS, took * 20));
    else pausedUntil.delete(name);
    if (!opensNow(first.history.detections, first.at, first.history.resets, standing.threshold)) return;
    step = await transaction(scope, entity, async (trx, stillSince) => {
      const locks = locksOf(scope, first.history);
      await lockNames(trx, locks);
      const { history, at } = await read(trx, scope, entity, stillSince);
      if (locksOf(scope, history).some((name) => !locks.includes(name))) throw new RetryTransaction();
      return decide(trx, scope, history, at, standing);
    });
  }
  if (!step) return;
  (step.opened ? outcome.opened : outcome.updated).push(step.incidentId);
  if (entity.type === 'ip') {
    const known = outcome.addresses.get(step.incidentId) ?? new Set<string>();
    outcome.addresses.set(step.incidentId, known.add(entity.value));
  }
}

function join(scope: Scope, entity: EntityRef, ids: string[]): Promise<Decision | null> {
  return transaction(scope, entity, async (trx) => {
    const before = await freeRows(trx, scope, entity, ids);
    const keys = [...ownKeys(entity), ...before.flatMap((r) => r.grouping_key ?? [])].slice(0, MAX_LOCKS);
    await lockNames(trx, keys.map((key) => lockName(scope, key)));
    const target = await ownIncident(trx, scope, entity);
    const rows = await freeRows(trx, scope, entity, before.map((r) => r.id));
    // Closed meanwhile: start again and look at the score.
    if (!target) throw new RetryTransaction();
    if (rows.length === 0) return null;
    const incident = (await lockIncidents(trx, scope.organizationId, [target])).get(target);
    if (!incident || !isActive(incident.status)) throw new RetryTransaction();
    await takeKeys(trx, scope, entity, target, rows);
    const step = await attach(trx, scope, incident, rows);
    return step.updated ? { incidentId: target, opened: false } : null;
  });
}

interface Decision {
  incidentId: string;
  opened: boolean;
}

/** Contributions with their rows; false positives are not contributions. */
function contributing(history: EntityHistory, at: Date): { contribution: Contribution; row: HistoryRow }[] {
  const rows = new Map(history.rows.map((r) => [r.detection.id, r]));
  return scoreAt(history.detections, at, history.resets).contributions.map((contribution) => ({
    contribution,
    row: rows.get(contribution.detectionId)!,
  }));
}

/**
 * The open security incident that already concerns the entity: the one of its
 * score, the one of its address, or one that holds what makes its score (the
 * most of what is mainly about it, then the most points, then the oldest).
 */
async function incidentOf(
  trx: Trx,
  scope: Scope,
  history: EntityHistory,
  parts: { contribution: Contribution; row: HistoryRow }[]
): Promise<string | null> {
  const own = ownKeys(history.entity);
  const live = await liveKeys(trx, scope, own);
  for (const key of own) {
    const found = live.get(key);
    if (found?.incident_id && found.incident_status && isActive(found.incident_status)) return found.incident_id;
  }
  const id = entityId(history.entity);
  const held = new Map<string, { mine: number; points: number; created: number }>();
  for (const { contribution, row } of parts) {
    if (!row.incidentId || !row.incident || !isActive(row.incident.status) || row.incident.source !== 'sigma') continue;
    const known = held.get(row.incidentId) ?? { mine: 0, points: 0, created: row.incident.createdAt.getTime() };
    if (row.primary === id) known.mine++;
    known.points += contribution.points;
    held.set(row.incidentId, known);
  }
  const best = [...held].sort(
    ([a, x], [b, y]) => y.mine - x.mine || y.points - x.points || x.created - y.created || (a < b ? -1 : 1)
  )[0];
  return best?.[0] ?? null;
}

async function decide(
  trx: Trx,
  scope: Scope,
  history: EntityHistory,
  at: Date,
  standing: Standing
): Promise<Decision | null> {
  const reason = opensNow(history.detections, at, history.resets, standing.threshold);
  if (!reason) return null;
  const parts = contributing(history, at);
  const target = await incidentOf(trx, scope, history, parts);
  // A critical somebody already closed the incident of does not open another one.
  if (
    !target &&
    reason === 'critical' &&
    !parts.some((p) => p.contribution.severity === 'critical' && (!p.row.incidentId || isActive(p.row.incident!.status)))
  ) {
    return null;
  }

  const free = parts.filter((p) => !p.row.incidentId).map((p) => p.row.detection.id);
  const rows = await freeRows(trx, scope, history.entity, free);
  if (target) {
    const incident = (await lockIncidents(trx, scope.organizationId, [target])).get(target);
    if (!incident || !isActive(incident.status)) throw new RetryTransaction();
    const joined = (await ownIncident(trx, scope, history.entity)) === target;
    await takeKeys(trx, scope, history.entity, target, rows);
    const step = rows.length > 0 ? await attach(trx, scope, incident, rows) : { updated: undefined };
    return step.updated || !joined ? { incidentId: target, opened: false } : null;
  }

  const key = riskKey(history.entity.type, history.entity.value);
  const previous = (await liveKeys(trx, scope, [key])).get(key)?.incident_id ?? null;
  const id = await openIncident(trx, scope, history, at, standing, parts, rows, previous);
  return { incidentId: id, opened: true };
}

/**
 * Gives the incident the key of the score, so that closing it resets the
 * entity, and the free keys of the entity, so that what follows joins it
 * instead of opening another one.
 */
async function takeKeys(trx: Trx, scope: Scope, entity: EntityRef, incidentId: string, rows: DetectionRow[]): Promise<void> {
  const keys = [...new Set([...ownKeys(entity), ...rows.flatMap((r) => r.grouping_key ?? [])])].slice(0, MAX_LOCKS);
  const live = await liveKeys(trx, scope, keys);
  const now = new Date();
  for (const key of keys) {
    const found = live.get(key);
    const taken = found?.incident_id && found.incident_status && isActive(found.incident_status);
    if (taken && found.incident_id !== incidentId) continue;
    if (found?.incident_id === incidentId) continue;
    await giveKey(trx, scope, key, incidentId, { created: now, lastDetection: now, byAnalyst: false });
  }
}

function titleOf(entity: EntityRef): string {
  const hashed = /^\[HASH:([0-9a-f]+)\]$/.exec(entity.value);
  const who = hashed ? `hidden value ${hashed[1].slice(0, 8)}` : entity.value;
  const kind = entity.type === 'ip' ? 'address' : entity.type;
  // eslint-disable-next-line no-control-regex
  const title = `High risk ${kind}: ${who}`.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  return title.length > 500 ? `${title.slice(0, 497)}...` : title;
}

async function openIncident(
  trx: Trx,
  scope: Scope,
  history: EntityHistory,
  at: Date,
  standing: Standing,
  parts: { contribution: Contribution; row: HistoryRow }[],
  rows: DetectionRow[],
  previousId: string | null
): Promise<string> {
  const id = randomUUID();
  const { score } = scoreAt(history.detections, at, history.resets);
  const worst = highestSeverity(parts.map((p) => p.contribution.severity));
  const rules = describeRules(parts.map((p) => p.row.ruleTitle));
  // The score of a person is not written where every member reads it.
  const why =
    history.entity.type === 'user'
      ? 'The risk score of this user reached its threshold.'
      : `The risk score reached ${score} (threshold ${standing.threshold}).`;
  const facts = rows.length > 0 ? summarize(rows) : null;
  // Also what made earlier scores: whatever still names the entity.
  const own = await liveKeys(trx, scope, ownKeys(history.entity));
  const label = await inheritedLabel(trx, scope.organizationId, [
    { from: 'previous', ids: [previousId] },
    { from: 'linked', ids: [...[...own.values()].map((k) => k.incident_id), ...history.rows.map((r) => r.incidentId)] },
  ]);
  await trx
    .insertInto('incidents')
    .values({
      id,
      organization_id: scope.organizationId,
      project_id: scope.projectId,
      title: titleOf(history.entity),
      description: `${why} ${rules}`,
      status: 'open',
      source: 'sigma',
      detection_count: rows.length,
      previous_incident_id: previousId,
      pending_notice: JSON.stringify({ id: randomUUID(), kind: 'opened' }),
      ...(facts ?? { time_window_start: null, time_window_end: null }),
      severity: isMoreSevere(worst, 'high') ? worst : 'high',
      tlp: label?.tlp ?? null,
    })
    .execute();
  await trx
    .insertInto('incident_history')
    .values({
      incident_id: id,
      user_id: null,
      action: 'created',
      field_name: null,
      old_value: null,
      new_value: null,
      metadata: { reason: 'risk_score', entityType: history.entity.type },
    })
    .execute();
  await noteInheritedLabel(trx, id, label);
  if (rows.length > 0 && (await claim(trx, scope, id, rows)).length !== rows.length) throw new RetryTransaction();
  await takeKeys(trx, scope, history.entity, id, rows);
  return id;
}

/** Detections this recent are looked at again, in case a worker stopped before evaluating them. */
const SWEEP_MS = 15 * 60_000;
const SWEEP_LIMIT = 5_000;
/** Kept between two sweeps, for detections stored while one was running. */
const SWEEP_OVERLAP_MS = 60_000;
/** Up to when this process has looked, by organization. */
const sweptUntil = new Map<string, number>();

export async function sweepRisk(before: Date): Promise<{ organizationId: string; outcome: RiskOutcome }[]> {
  // tenant-scope-ok: finds the organizations that turned the score on, each one is then handled on its own
  const orgs = await sql<{ organization_id: string }>`
    SELECT s.organization_id FROM organization_detection_settings s
    JOIN organizations o ON o.id = s.organization_id AND o.deleted_at IS NULL
    WHERE s.entity_risk_enabled_at IS NOT NULL OR s.user_risk_enabled
  `.execute(db);
  const outcomes: { organizationId: string; outcome: RiskOutcome }[] = [];
  for (const { organization_id: organizationId } of orgs.rows) {
    try {
      const from = Math.max(before.getTime() - SWEEP_MS, (sweptUntil.get(organizationId) ?? 0) - SWEEP_OVERLAP_MS);
      const recent = await db
        .selectFrom('detection_events')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('time', '>', new Date(from))
        .where('time', '<', before)
        .where('grouping_state', 'in', ['apart', 'grouped'])
        .orderBy('time', 'desc')
        .limit(SWEEP_LIMIT)
        .execute();
      const outcome = await evaluateRisk(organizationId, recent.map((r) => r.id), { sweep: true });
      // What failed is looked at again.
      if (outcome.failed === 0) sweptUntil.set(organizationId, before.getTime());
      outcomes.push({ organizationId, outcome });
    } catch (error) {
      console.error(`[RiskScore] Organization ${organizationId} left for the next run:`, error);
    }
  }
  return outcomes;
}
