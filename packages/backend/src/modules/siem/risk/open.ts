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
import { getFrontendUrl } from '../../../lib/email-templates.js';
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
  MAX_HISTORY,
  ownKeys,
  scoredEntities,
  type EntityHistory,
  type EntityRef,
  type HistoryRow,
} from './history.js';
import { opensNow, POINTS, scoreAt } from './score.js';
import { loadRiskSettings, scoredSince, shareSettingsLock } from './settings.js';
import type { Contribution } from './types.js';

export interface RiskOutcome {
  opened: string[];
  updated: string[];
  /** Entities whose evaluation threw. */
  failed: number;
  evaluated: number;
  /** Entities left to the recovery job, so that a large job does not hold up the others. */
  deferred: number;
  addresses: Map<string, Set<string>>;
}

/** The attacker first: what it opens, the user and the host then join. */
const ORDER = { ip: 0, user: 1, host: 2 } as const;
const MAX_LOCKS = 200;

/** A computation slower than this buys its entity a pause, twenty times as long. */
const SLOW_MS = 200;
const MAX_PAUSE_MS = 60_000;
/** What one job may spend on the score: the worker runs them one at a time, for every organization. */
export const MAX_PER_JOB = 50;
const JOB_BUDGET_MS = 2_000;
/** Until when each slow entity of this process is left to the recovery job. */
const pausedUntil = new Map<string, number>();

export async function evaluateRisk(
  organizationId: string,
  detectionIds: string[],
  opts: { sweep?: boolean } = {}
): Promise<RiskOutcome> {
  const outcome: RiskOutcome = { opened: [], updated: [], failed: 0, evaluated: 0, deferred: 0, addresses: new Map() };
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
      const at = new Date(row.time).getTime();
      const known = wanted.get(id) ?? { projectId: row.project_id, entity, ids: [], urgent: false, rank: 0, since: at };
      known.ids.push(row.id);
      known.since = Math.min(known.since, at);
      known.rank = Math.max(known.rank, POINTS[row.severity]);
      // A critical one opens at once, whatever the computation costs.
      known.urgent ||= row.severity === 'critical';
      wanted.set(id, known);
    }
  }
  if (wanted.size === 0) return outcome;

  const standingOf = standings(await listGroups(organizationId));
  // The most severe first, and of equals the attacker before who it reached.
  const ordered = [...wanted.keys()]
    .sort((a, b) => {
      const [x, y] = [wanted.get(a)!, wanted.get(b)!];
      return y.rank - x.rank || ORDER[x.entity.type] - ORDER[y.entity.type] || (a < b ? -1 : 1);
    })
    .map((id) => wanted.get(id)!);
  const started = Date.now();
  for (const [position, { projectId, entity, ids, urgent }] of ordered.entries()) {
    // The recovery job reads the same detections again and has no such limit.
    if (!opts.sweep && (outcome.evaluated >= MAX_PER_JOB || Date.now() - started > JOB_BUDGET_MS)) {
      const left = ordered.slice(position);
      outcome.deferred = left.length;
      await comeBackTo(organizationId, Math.min(...left.map((w) => w.since)));
      break;
    }
    const standing = standingOf(entity.type, entity.value);
    if (standing.excluded) continue;
    outcome.evaluated++;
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
  /** Points of its most severe detection in this job. */
  rank: number;
  /** When the oldest of them was stored. */
  since: number;
}

async function read(
  executor: typeof db,
  scope: Scope,
  entity: EntityRef,
  since: Date
): Promise<{ history: EntityHistory; at: Date; partial: boolean }> {
  const now = await databaseNow(executor);
  const rows = await loadHistory(executor, {
    organizationId: scope.organizationId,
    projectIds: [scope.projectId],
    entities: [entity],
    at: now,
  });
  const keys = await loadKeyFacts(executor, scope.organizationId, ownKeys(entity));
  const resets = await loadResets(executor, scope.organizationId, [entity]);
  return {
    history: entityHistory(scope.projectId, entity, rows, keys, resets, since),
    at: atLeast(now, rows),
    partial: rows.length >= MAX_HISTORY,
  };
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
    if (!opening(first.history, first.at, standing, first.partial)) return;
    step = await transaction(scope, entity, async (trx, stillSince) => {
      const locks = locksOf(scope, first.history);
      await lockNames(trx, locks);
      const { history, at, partial } = await read(trx, scope, entity, stillSince);
      if (locksOf(scope, history).some((name) => !locks.includes(name))) throw new RetryTransaction();
      return decide(trx, scope, history, at, standing, partial);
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

/**
 * Why the entity should have an incident now, or null. When only the newest
 * detections could be read the sum is not the score (repeats are numbered from
 * the middle), so only a critical one opens.
 */
function opening(history: EntityHistory, at: Date, standing: Standing, partial: boolean): 'score' | 'critical' | null {
  const reason = opensNow(history.opening, at, history.resets, standing.threshold);
  if (!reason || !partial) return reason;
  const critical =
    standing.threshold <= POINTS.critical &&
    scoreAt(history.opening, at, history.resets).contributions.some((c) => c.severity === 'critical');
  return critical ? 'critical' : null;
}

/** What counts towards opening, with its rows. */
function contributing(history: EntityHistory, at: Date): { contribution: Contribution; row: HistoryRow }[] {
  const rows = new Map(history.rows.map((r) => [r.detection.id, r]));
  return scoreAt(history.opening, at, history.resets).contributions.map((contribution) => ({
    contribution,
    row: rows.get(contribution.detectionId)!,
  }));
}

/**
 * The open security incident of the entity itself: the one of its score, the
 * one of its address, or the one with the most detections mainly about it, then
 * the oldest. An incident about somebody else that only names it never is.
 */
async function incidentOf(trx: Trx, scope: Scope, history: EntityHistory): Promise<string | null> {
  const keys = ownKeys(history.entity);
  const live = await liveKeys(trx, scope, keys);
  for (const key of keys) {
    const found = live.get(key);
    if (found?.incident_id && found.incident_status && isActive(found.incident_status)) return found.incident_id;
  }
  const id = entityId(history.entity);
  const held = new Map<string, { mine: number; created: number }>();
  for (const row of history.rows) {
    if (!row.incidentId || !history.own.has(row.incidentId)) continue;
    if (!isActive(row.incident!.status) || row.incident!.source !== 'sigma') continue;
    const known = held.get(row.incidentId) ?? { mine: 0, created: row.incident!.createdAt.getTime() };
    if (row.primary === id) known.mine++;
    held.set(row.incidentId, known);
  }
  const best = [...held].sort(([a, x], [b, y]) => y.mine - x.mine || x.created - y.created || (a < b ? -1 : 1))[0];
  return best?.[0] ?? null;
}

async function decide(
  trx: Trx,
  scope: Scope,
  history: EntityHistory,
  at: Date,
  standing: Standing,
  partial: boolean
): Promise<Decision | null> {
  if (!opening(history, at, standing, partial)) return null;
  const parts = contributing(history, at);
  const target = await incidentOf(trx, scope, history);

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

/** Where the pages show what made the score. */
function entityPath(entity: EntityRef, projectId: string | null): string {
  const params = new URLSearchParams({ type: entity.type, value: entity.value });
  if (projectId) params.set('projectId', projectId);
  return `/dashboard/security/entities/detail?${params}`;
}

const minute = (at: Date) => at.toISOString().slice(0, 16).replace('T', ' ');

/** How many addresses, over what time and on which services the points were gathered. */
function spread(parts: { contribution: Contribution; row: HistoryRow }[]) {
  const addresses = new Set(
    parts.flatMap((p) => (p.row.entities ?? []).filter((e) => e.type === 'ip').map((e) => e.value))
  );
  const times = parts.map((p) => p.contribution.at.getTime());
  const from = new Date(Math.min(...times));
  const to = new Date(Math.max(...times));
  const where =
    addresses.size === 0 ? 'with no address' : `from ${addresses.size} ${addresses.size === 1 ? 'address' : 'addresses'}`;
  return {
    from,
    to,
    services: [...new Set(parts.map((p) => p.row.service))].slice(0, 20),
    text: `${parts.length} ${parts.length === 1 ? 'detection' : 'detections'} ${where}, between ${minute(from)} and ${minute(to)} UTC.`,
  };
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
  const reached =
    history.entity.type === 'user'
      ? 'The risk score of this user reached its threshold.'
      : `The risk score reached ${score} (threshold ${standing.threshold}).`;
  const gathered = spread(parts);
  const path = entityPath(history.entity, scope.projectId);
  // The link early: notices cut long descriptions.
  const why = `${reached} ${gathered.text} What made it: ${getFrontendUrl()}${path}`;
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
      ...facts,
      time_window_start: gathered.from,
      time_window_end: gathered.to,
      affected_services: gathered.services,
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
      metadata: { reason: 'risk_score', entityType: history.entity.type, entityPath: path },
    })
    .execute();
  await noteInheritedLabel(trx, id, label);
  if (rows.length > 0 && (await claim(trx, scope, id, rows)).length !== rows.length) throw new RetryTransaction();
  await takeKeys(trx, scope, history.entity, id, rows);
  return id;
}

/** Where the recovery job starts when it has nothing to go on from: a worker stopped, or has just started. */
const SWEEP_MS = 15 * 60_000;
/** However far behind, older ones are left to their next detection. */
const SWEEP_REACH_MS = 24 * 3_600_000;
/** One step, and how long one pass keeps taking steps for one organization. */
const SWEEP_PAGE = 1_000;
const SWEEP_PAGES = 50;
const SWEEP_BUDGET_MS = 30_000;
/** Read again after catching up, for detections stored while the pass was running. */
const SWEEP_OVERLAP_MS = 60_000;
const FIRST_ID = '00000000-0000-0000-0000-000000000000';

/**
 * The last detection the recovery job has looked at, kept with the settings of
 * the organization so that a restart loses nothing. Every write is one
 * statement that checks what it replaces: several workers share the row.
 */
interface Cursor {
  /** As the database writes it: a JavaScript date would lose its microseconds. */
  time: string | null;
  id: string | null;
}

async function loadCursor(organizationId: string): Promise<Cursor> {
  const row = await db
    .selectFrom('organization_detection_settings')
    .select([sql<string | null>`risk_swept_until::text`.as('time'), 'risk_swept_id as id'])
    .where('organization_id', '=', organizationId)
    .executeTakeFirst();
  return row ?? { time: null, id: null };
}

/** False when somebody else moved it since `from` was read. */
async function moveCursor(organizationId: string, from: Cursor, to: Cursor): Promise<boolean> {
  const moved = await db
    .updateTable('organization_detection_settings')
    .set({ risk_swept_until: sql<Date>`${to.time}::timestamptz`, risk_swept_id: to.id })
    .where('organization_id', '=', organizationId)
    .where(sql<boolean>`risk_swept_until IS NOT DISTINCT FROM ${from.time}::timestamptz`)
    .where(sql<boolean>`risk_swept_id IS NOT DISTINCT FROM ${from.id}::uuid`)
    .executeTakeFirst();
  return Number(moved.numUpdatedRows) === 1;
}

const cursorAt = (time: number): Cursor => ({ time: new Date(time).toISOString(), id: FIRST_ID });

/** Makes the recovery job read again from a detection a job had no time for. Only ever moves back. */
async function comeBackTo(organizationId: string, time: number): Promise<void> {
  const to = cursorAt(time - 1);
  // Without a place the job starts SWEEP_MS ago: only something older needs one.
  const needsOne = Date.now() - time >= SWEEP_MS / 2;
  await db
    .updateTable('organization_detection_settings')
    .set({ risk_swept_until: sql<Date>`${to.time}::timestamptz`, risk_swept_id: to.id })
    .where('organization_id', '=', organizationId)
    .where(sql<boolean>`(risk_swept_until > ${to.time}::timestamptz OR (risk_swept_until IS NULL AND ${needsOne}::boolean))`)
    .execute();
}

/**
 * Looks again at what was stored, oldest first, from where the last pass
 * stopped: whatever a job left behind, or a worker stopped before evaluating.
 */
export async function sweepRisk(
  before: Date,
  opts: { pages?: number } = {}
): Promise<{ organizationId: string; outcome: RiskOutcome }[]> {
  // tenant-scope-ok: finds the organizations that turned the score on, each one is then handled on its own
  const orgs = await sql<{ organization_id: string }>`
    SELECT s.organization_id FROM organization_detection_settings s
    JOIN organizations o ON o.id = s.organization_id AND o.deleted_at IS NULL
    WHERE s.entity_risk_enabled_at IS NOT NULL OR s.user_risk_enabled
  `.execute(db);
  const outcomes: { organizationId: string; outcome: RiskOutcome }[] = [];
  for (const { organization_id: organizationId } of orgs.rows) {
    try {
      await sweepOrganization(organizationId, before, opts.pages ?? SWEEP_PAGES, outcomes);
    } catch (error) {
      console.error(`[RiskScore] Organization ${organizationId} left for the next run:`, error);
    }
  }
  return outcomes;
}

async function sweepOrganization(
  organizationId: string,
  before: Date,
  pages: number,
  outcomes: { organizationId: string; outcome: RiskOutcome }[]
): Promise<void> {
  const started = Date.now();
  let stored = await loadCursor(organizationId);
  let cursor = stored;
  const reach = before.getTime() - SWEEP_REACH_MS;
  if (!cursor.time || Date.parse(cursor.time) < reach) cursor = cursorAt(cursor.time ? reach : before.getTime() - SWEEP_MS);
  for (let page = 0; page < pages && Date.now() - started < SWEEP_BUDGET_MS; page++) {
    const recent: { id: string; at: string }[] = await db
      .selectFrom('detection_events')
      .select(['id', sql<string>`time::text`.as('at')])
      .where('organization_id', '=', organizationId)
      .where('time', '>=', sql<Date>`${cursor.time}::timestamptz`)
      .where(sql<boolean>`(time, id) > (${cursor.time}::timestamptz, ${cursor.id}::uuid)`)
      .where('time', '<', before)
      .where('grouping_state', 'in', ['apart', 'grouped'])
      .orderBy('time')
      .orderBy('id')
      .limit(SWEEP_PAGE)
      .execute();
    const outcome = await evaluateRisk(organizationId, recent.map((r) => r.id), { sweep: true });
    outcomes.push({ organizationId, outcome });
    // What failed is read again.
    if (outcome.failed > 0) return;
    const last = recent[recent.length - 1];
    const caughtUp = recent.length < SWEEP_PAGE;
    cursor = caughtUp ? cursorAt(before.getTime() - SWEEP_OVERLAP_MS) : { time: last.at, id: last.id };
    // Not moved on when a job asked to come back meanwhile, or another worker was here.
    if (!(await moveCursor(organizationId, stored, cursor)) || caughtUp) return;
    stored = await loadCursor(organizationId);
  }
}
