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
import { withoutNames } from '@logtide/shared';
import { db } from '../../../database/connection.js';
import type { PendingNoticeRow } from '../../../database/types.js';
import { sourceIdOf } from '../detection-source.js';
import { getFrontendUrl } from '../../../lib/email-templates.js';
import { withIncidentActor } from '../../incidents/actor.js';
import { inheritedLabel, noteInheritedLabel } from '../../incidents/inherited-label.js';
import { describeRules, summarize } from '../grouping/aggregate.js';
import { attach, claim } from '../grouping/group.js';
import { riskKey } from '../grouping/key.js';
import {
  DETECTION_COLUMNS,
  fileIntegrityOnly,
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
import { highestSeverity, isMoreSevere, opensIncident } from '../grouping/thresholds.js';
import { entityPath, marker, nameOf } from './account.js';
import { groupedScore, type GroupedScore } from './grouped.js';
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
  statusVersion,
  type EntityHistory,
  type EntityRef,
  type HistoryRow,
} from './history.js';
import { spellingsOf, USER_RISK_TITLE } from './outgoing.js';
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

/**
 * What the score may cost. The worker runs one Sigma job at a time for every
 * organization, so an organization with noisy entities gets a share of it, not
 * all of it. Tests change these.
 */
export const limits = {
  /** A computation slower than this counts against the share, and buys its entity a pause twenty times as long. */
  slowMs: 200,
  /** Time the slow reads of one organization may take in a minute. */
  sharePerMinuteMs: 6_000,
  /** And, apart from that, the sums of the recovery job: nothing else can spend it. */
  sumsPerMinuteMs: 30_000,
  /** Slow computations one job does before it leaves the rest to the recovery job. */
  perJobMs: 300,
  /** Past this many detections an entity is summed by the database, outside the jobs. */
  history: MAX_HISTORY,
  /** Time one pass of the recovery job may take over all organizations... */
  passMs: 60_000,
  /** ...and the least each of them gets of it, so that everybody has a turn. */
  orgMinMs: 4_000,
  /** For a test: the clock of the pass, and what runs when an organization has its turn. */
  clock: () => Date.now(),
  served: undefined as undefined | ((organizationId: string, until: number) => void),
  /** For a test to act between the sum and the locks. */
  afterSum: undefined as undefined | (() => Promise<void>),
};
const MAX_PAUSE_MS = 60_000;

/**
 * Two shares for each organization: `reads` for slow reads, `sums` for what the
 * database sums for the recovery job. Refilled with time, and gone below zero
 * by a long computation.
 */
type Share = 'reads' | 'sums';
const shares = new Map<string, { left: number; at: number }>();

function shareLeft(organizationId: string, share: Share): number {
  const full = share === 'reads' ? limits.sharePerMinuteMs : limits.sumsPerMinuteMs;
  const name = `${organizationId}|${share}`;
  const now = Date.now();
  const known = shares.get(name) ?? { left: full, at: now };
  known.left = Math.min(full, known.left + ((now - known.at) * full) / 60_000);
  known.at = now;
  shares.set(name, known);
  return known.left;
}

function spend(organizationId: string, share: Share, ms: number): void {
  shareLeft(organizationId, share);
  shares.get(`${organizationId}|${share}`)!.left -= ms;
}

/** Entities with more detections than can be read, as last seen. A job does not read them again. */
const cut = new Map<string, number>();

/**
 * Entities a computation is owed to, by organization: the recovery job does
 * them as the share allows, and does not move past them until then.
 */
const owed = new Map<string, Map<string, Wanted>>();
/** Up to when the last computation of a slow entity saw its detections. */
const seenUntil = new Map<string, number>();

function owe(organizationId: string, name: string, wanted: Wanted): void {
  const mine = owed.get(organizationId) ?? new Map<string, Wanted>();
  owed.set(organizationId, mine);
  const known = mine.get(name);
  if (!known) mine.set(name, { ...wanted });
  else {
    known.ids = [...new Set([...known.ids, ...wanted.ids])].slice(-100);
    known.rank = Math.max(known.rank, wanted.rank);
    known.urgent ||= wanted.urgent;
    known.since = Math.min(known.since, wanted.since);
    known.latest = Math.max(known.latest, wanted.latest);
  }
}

/** Past this an entry is of no use: the recovery job reaches no further back. */
const REMEMBERED_MS = 24 * 3_600_000;
/** Names come from whoever writes the logs: no map grows past this. */
const MAX_REMEMBERED = 10_000;

/** Forgets the slow entities nothing has been heard of for a long time. */
function forgetOld(now: number): void {
  for (const map of [seenUntil, pausedUntil, cut]) {
    for (const [name, at] of map) if (at < now - REMEMBERED_MS) map.delete(name);
    // In the order they were first added: the oldest go.
    for (const name of map.keys()) {
      if (map.size <= MAX_REMEMBERED) break;
      map.delete(name);
    }
  }
  for (const mine of owed.values()) {
    for (const [name, wanted] of mine) if (wanted.since < now - REMEMBERED_MS) mine.delete(name);
  }
}

/** The oldest detection still waiting for a computation, if any. */
const oldestOwed = (organizationId: string) =>
  Math.min(Infinity, ...[...(owed.get(organizationId)?.values() ?? [])].map((w) => w.since));
const HOUR_MS = 3_600_000;
const WOULD_OPEN_ROWS = 200;
/** What one job may spend on the score: the worker runs them one at a time, for every organization. */
export const MAX_PER_JOB = 50;
const JOB_BUDGET_MS = 2_000;
/** Until when each slow entity of this process is left alone by the jobs. */
const pausedUntil = new Map<string, number>();

export async function evaluateRisk(
  organizationId: string,
  detectionIds: string[],
  opts: { sweep?: boolean; paged?: boolean } = {}
): Promise<RiskOutcome> {
  const outcome: RiskOutcome = { opened: [], updated: [], failed: 0, evaluated: 0, deferred: 0, addresses: new Map() };
  if (detectionIds.length === 0) return outcome;
  const settings = await loadRiskSettings(db, organizationId);
  if (!settings.entitiesSince && !settings.usersSince) return outcome;

  const rows = await db
    .selectFrom('detection_events')
    .select(['id', 'project_id', 'entities', 'time', 'severity', 'incident_id'])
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
      const known = wanted.get(id) ??
        { projectId: row.project_id, entity, ids: [], urgent: false, rank: 0, since: at, latest: at };
      known.ids.push(row.id);
      known.since = Math.min(known.since, at);
      known.latest = Math.max(known.latest, at);
      known.rank = Math.max(known.rank, POINTS[row.severity]);
      // A critical one that rule grouping has not placed opens at once, whatever it costs.
      known.urgent ||= row.severity === 'critical' && row.incident_id === null;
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
  const spent = { slowMs: 0 };
  for (const [position, one] of ordered.entries()) {
    const { projectId, entity, ids, urgent } = one;
    // The recovery job reads the same detections again and has no such limit.
    if (!opts.sweep && (outcome.evaluated >= MAX_PER_JOB || Date.now() - started > JOB_BUDGET_MS)) {
      const left = ordered.slice(position);
      outcome.deferred = left.length;
      readAhead.delete(organizationId);
      await comeBackTo(organizationId, Math.min(...left.map((w) => w.since)));
      break;
    }
    const standing = standingOf(entity.type, entity.value);
    if (standing.excluded) continue;
    outcome.evaluated++;
    const scope = { organizationId, projectId };
    const name = `${organizationId}|${factsId(projectId, entityId(entity))}`;
    const sweep = opts.sweep === true;
    // Already seen by a computation that was owed and has been paid.
    if (sweep && (seenUntil.get(name) ?? 0) >= one.latest) continue;
    // A job is not held up by one slow computation after another.
    if (!sweep && !urgent && spent.slowMs >= limits.perJobMs) {
      owe(organizationId, name, one);
      outcome.deferred++;
      await comeBackTo(organizationId, one.since);
      continue;
    }
    try {
      const turn = { name, wanted: one, sweep, paged: opts.paged === true, spent };
      await withRetries(() => evaluateEntity(scope, entity, ids, standing, outcome, turn));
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
  /** When the oldest and the newest of them were stored. */
  since: number;
  latest: number;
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
    limit: limits.history,
  });
  const keys = await loadKeyFacts(executor, scope.organizationId, ownKeys(entity));
  const resets = await loadResets(executor, scope.organizationId, [entity]);
  return {
    history: entityHistory(scope.projectId, entity, rows, keys, resets, since),
    at: atLeast(now, rows),
    partial: rows.length >= limits.history,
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

interface Turn {
  name: string;
  wanted: Wanted;
  /** Of the recovery job, which sums in the database and waits for no pause. */
  sweep: boolean;
  /** Of its reading of the pages: sums are left for the end, where each entity has one. */
  paged: boolean;
  /** Slow time of the job so far. */
  spent: { slowMs: number };
}

async function evaluateEntity(
  scope: Scope,
  entity: EntityRef,
  ids: string[],
  standing: Standing,
  outcome: RiskOutcome,
  turn: Turn
): Promise<void> {
  const { name, wanted, sweep, paged } = turn;
  let step: Decision | null;
  if (await ownIncident(db, scope, entity)) {
    // Its score already has an incident open: what is new joins it, without computing anything.
    owed.get(scope.organizationId)?.delete(name);
    step = await join(scope, entity, ids);
  } else {
    const settings = await loadRiskSettings(db, scope.organizationId);
    const since = scoredSince(settings, entity.type);
    if (!since) return;
    // Too many to read: a job does not try, and only an unplaced critical could open from one.
    if (cut.has(name)) {
      if (sweep ? paged || shareLeft(scope.organizationId, 'sums') <= 0 : !wanted.urgent) {
        return putOff(scope, turn, outcome);
      }
    } else if (pausedUntil.has(name)) {
      // Known to be slow: it waits for its pause, and for the share of its organization.
      const resting = pausedUntil.get(name)! > Date.now() || shareLeft(scope.organizationId, 'reads') <= 0;
      if (sweep ? shareLeft(scope.organizationId, 'reads') <= 0 : resting && !wanted.urgent) {
        return putOff(scope, turn, outcome);
      }
    }
    // Without locks first: most entities are far from their threshold.
    const started = Date.now();
    const first = await read(db, scope, entity, since);
    // More than can be read: the database numbers and sums them, only outside the jobs.
    const summed = first.partial && sweep;
    // Taken before the sum, to notice what is marked while it runs. Not asked for the others.
    const version = summed ? await statusVersion(db, scope.organizationId) : null;
    const grouped = summed ? await askDatabase(scope, entity, first.at, since) : null;
    const took = Date.now() - started;
    if (took > limits.slowMs || first.partial) {
      spend(scope.organizationId, first.partial && sweep ? 'sums' : 'reads', took);
      turn.spent.slowMs += took;
      pausedUntil.set(name, Date.now() + Math.min(MAX_PAUSE_MS, took * 20));
    } else {
      pausedUntil.delete(name);
    }
    if (first.partial) cut.set(name, Date.now());
    else cut.delete(name);
    if (first.partial && !sweep) await putOff(scope, turn, outcome);
    else {
      owed.get(scope.organizationId)?.delete(name);
      if (first.partial) seenUntil.set(name, first.at.getTime());
    }
    await limits.afterSum?.();
    if (!opening(first.history, first.at, standing, first.partial, grouped)) return;
    step = await transaction(scope, entity, async (trx, stillSince) => {
      const locks = locksOf(scope, first.history);
      await lockNames(trx, locks);
      const { history, at, partial } = await read(trx, scope, entity, stillSince);
      if (locksOf(scope, history).some((name) => !locks.includes(name))) throw new RetryTransaction();
      // Closed, marked or reset in between: the sum asked before no longer holds.
      const changed =
        grouped !== null &&
        (latest(history.resets) !== latest(first.history.resets) ||
          (await statusVersion(trx, scope.organizationId)) !== version);
      if (changed) throw new RetryTransaction();
      return decide(trx, scope, history, at, standing, partial, grouped);
    });
  }
  if (!step) return;
  (step.opened ? outcome.opened : outcome.updated).push(step.incidentId);
  if (entity.type === 'ip') {
    const known = outcome.addresses.get(step.incidentId) ?? new Set<string>();
    outcome.addresses.set(step.incidentId, known.add(entity.value));
  }
}

/** Leaves an entity to the recovery job, which comes back to it. */
async function putOff(scope: Scope, turn: Turn, outcome: RiskOutcome): Promise<void> {
  owe(scope.organizationId, turn.name, turn.wanted);
  outcome.deferred++;
  await comeBackTo(scope.organizationId, turn.wanted.since);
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
    await takeKeys(trx, scope, entity, target);
    const step = await attach(trx, scope, incident, rows);
    const told = await tellOfJoined(trx, scope, entity, target, rows, false);
    return step.updated || told ? { incidentId: target, opened: false } : null;
  });
}

interface Decision {
  incidentId: string;
  opened: boolean;
}

const latest = (dates: Date[]) => Math.max(...dates.map((d) => d.getTime()));

const askDatabase = (scope: Scope, entity: EntityRef, at: Date, since: Date) =>
  groupedScore(db, { ...scope, entity, at, since });

/**
 * Why the entity should have an incident now, or null. When only the newest
 * detections could be read, the database computes the score; if it does not
 * answer in time the sum of what was read is not the score (repeats are
 * numbered from the middle), and only a critical one opens.
 */
function opening(
  history: EntityHistory,
  at: Date,
  standing: Standing,
  partial: boolean,
  grouped: GroupedScore | null
): 'score' | 'critical' | null {
  const critical = (found: boolean) => (found && standing.threshold <= POINTS.critical ? 'critical' : null);
  if (grouped) {
    return grouped.opening.score >= standing.threshold ? 'score' : critical(grouped.opening.critical);
  }
  const reason = opensNow(history.opening, at, history.resets, standing.threshold);
  if (!reason || !partial) return reason;
  return critical(scoreAt(history.opening, at, history.resets).contributions.some((c) => c.severity === 'critical'));
}

/** A row standing for itself where no contribution could be computed. */
const asContribution = (row: HistoryRow): Contribution => ({
  detectionId: row.detection.id,
  ruleId: row.detection.ruleId,
  severity: row.detection.severity,
  at: row.detection.recordedAt,
  repeat: 1,
  points: 0,
});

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
  partial: boolean,
  grouped: GroupedScore | null
): Promise<Decision | null> {
  if (!opening(history, at, standing, partial, grouped)) return null;
  // Of a score the database computed, the newest detections describe it.
  const counted = contributing(history, at);
  const parts = counted.length > 0 ? counted : history.rows.map((row) => ({ row, contribution: asContribution(row) }));
  const target = await incidentOf(trx, scope, history);

  const free = parts.filter((p) => !p.row.incidentId).map((p) => p.row.detection.id);
  const rows = await freeRows(trx, scope, history.entity, free);
  if (target) {
    const incident = (await lockIncidents(trx, scope.organizationId, [target])).get(target);
    if (!incident || !isActive(incident.status)) throw new RetryTransaction();
    const joined = (await ownIncident(trx, scope, history.entity)) === target;
    await takeKeys(trx, scope, history.entity, target);
    const step = rows.length > 0 ? await attach(trx, scope, incident, rows) : { updated: undefined };
    const told = await tellOfJoined(trx, scope, history.entity, target, rows, true);
    return step.updated || !joined || told ? { incidentId: target, opened: false } : null;
  }

  const key = riskKey(history.entity.type, history.entity.value);
  const previous = (await liveKeys(trx, scope, [key])).get(key)?.incident_id ?? null;
  const score = grouped?.opening.score ?? scoreAt(history.opening, at, history.resets).score;
  const id = await openIncident(trx, scope, history, score, standing, parts, rows, previous, partial);
  return { incidentId: id, opened: true };
}

/**
 * Gives the incident the keys of the entity itself, so that closing it resets
 * the entity. Not the keys of the rules: what joins later has to pass here,
 * where people are told what rule grouping would have told them.
 */
async function takeKeys(trx: Trx, scope: Scope, entity: EntityRef, incidentId: string): Promise<void> {
  const keys = ownKeys(entity);
  const live = await liveKeys(trx, scope, keys);
  const now = new Date();
  for (const key of keys) {
    const found = live.get(key);
    if (found?.incident_id === incidentId) continue;
    if (found?.incident_id && found.incident_status && isActive(found.incident_status)) continue;
    await giveKey(trx, scope, key, incidentId, { created: now, lastDetection: now, byAnalyst: false });
  }
}

/** Whether rule grouping would open an incident from what a key received in the last hour. */
async function wouldOpen(trx: Trx, scope: Scope, key: string, incidentId: string): Promise<boolean> {
  const rows = await trx
    .selectFrom('detection_events as d')
    .select(['d.time', 'd.severity', 'd.sigma_rule_id', 'd.detector_id', 'd.external_rule_id'])
    .select(fileIntegrityOnly('d').as('passive'))
    .where('d.organization_id', '=', scope.organizationId)
    .where('d.project_id', scope.projectId === null ? 'is' : '=', scope.projectId)
    .where('d.grouping_key', '=', key)
    .where('d.time', '>', new Date(Date.now() - HOUR_MS))
    .where((eb) => eb.or([eb('d.incident_id', 'is', null), eb('d.incident_id', '=', incidentId)]))
    .orderBy('d.time', 'desc')
    .limit(WOULD_OPEN_ROWS)
    .execute();
  return opensIncident(
    rows.map((r) => ({
      time: new Date(r.time),
      severity: r.severity,
      ruleId: sourceIdOf(r),
      // As if the score had not taken them.
      placed: false,
      immediate: r.detector_id !== null,
      passive: !!r.passive,
    }))
  );
}

/**
 * Leaves a notice on a running incident the score added to: the first time the
 * entity crosses its threshold there, and once for each rule whose joined
 * detections would have opened an incident of their own. Joining is fine,
 * silence is not.
 */
async function tellOfJoined(
  trx: Trx,
  scope: Scope,
  entity: EntityRef,
  incidentId: string,
  rows: DetectionRow[],
  crossing: boolean
): Promise<boolean> {
  const history = await trx
    .selectFrom('incident_history')
    .select(['action', 'metadata'])
    .where('incident_id', '=', incidentId)
    .where((eb) => eb.or([eb('action', '=', 'created'), eb(sql`metadata ->> 'reason'`, '=', 'risk_score')]))
    .execute();
  const who = marker(entity);
  const toldRules = new Set(history.flatMap((h) => (h.metadata?.riskToldRules as string[] | undefined) ?? []));
  const crossed = history.some((h) => h.metadata?.riskCrossed === who);

  const news: string[] = [];
  const rules: string[] = [];
  const keys = [...new Set(rows.flatMap((r) => r.grouping_key ?? []))].slice(0, MAX_LOCKS);
  for (const key of keys) {
    const mine = rows.filter((r) => r.grouping_key === key && !toldRules.has(sourceIdOf(r)));
    if (mine.length === 0 || !(await wouldOpen(trx, scope, key, incidentId))) continue;
    for (const row of mine) {
      if (toldRules.has(sourceIdOf(row))) continue;
      toldRules.add(sourceIdOf(row));
      rules.push(sourceIdOf(row));
      news.push(row.rule_title);
    }
  }
  const first = crossing && !crossed;
  // Never said of a user: notices leave LogTide, and that score is for owners and admins.
  if (first && entity.type !== 'user') {
    const kind = entity.type === 'ip' ? 'address' : entity.type;
    // Named: a campaign is about many. What a RED incident is about is cut on the way out.
    // In full: what is cut out of a notice is looked for as a whole name.
    news.unshift(`the risk score of ${kind} ${nameOf(entity)} reached its threshold`);
  }
  if (news.length === 0 && !first) return false;

  const incident = await trx
    .selectFrom('incidents')
    .select('pending_notice')
    .where('id', '=', incidentId)
    .where('organization_id', '=', scope.organizationId)
    .executeTakeFirstOrThrow();
  const waiting = incident.pending_notice;
  // A notice of the opening still to be sent says it all.
  if (news.length > 0 && waiting?.kind !== 'opened') {
    const notice: PendingNoticeRow = {
      ...waiting,
      id: randomUUID(),
      kind: 'updated',
      rules: [...new Set([...(waiting?.rules ?? []), ...news])].slice(0, 20),
    };
    await trx
      .updateTable('incidents')
      .set({ pending_notice: JSON.stringify(notice) })
      .where('id', '=', incidentId)
      .where('organization_id', '=', scope.organizationId)
      .execute();
  }
  await trx
    .insertInto('incident_history')
    .values({
      incident_id: incidentId,
      user_id: null,
      action: 'detections_added',
      field_name: null,
      old_value: null,
      new_value: null,
      metadata: {
        reason: 'risk_score',
        // Of a user it is for owners and admins (see incidents/people.ts). The name is never written.
        entityType: entity.type,
        count: rows.length,
        riskToldRules: rules,
        ...(first && { riskCrossed: who }),
      },
    })
    .execute();
  return news.length > 0;
}

/** The score of a person is for owners and admins: every member reads a title. */
function titleOf(entity: EntityRef): string {
  if (entity.type === 'user') return USER_RISK_TITLE;
  const who = nameOf(entity);
  const kind = entity.type === 'ip' ? 'address' : entity.type;
  // eslint-disable-next-line no-control-regex
  const title = `High risk ${kind}: ${who}`.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  return title.length > 500 ? `${title.slice(0, 497)}...` : title;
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
  score: number,
  standing: Standing,
  parts: { contribution: Contribution; row: HistoryRow }[],
  rows: DetectionRow[],
  previousId: string | null,
  partial: boolean
): Promise<string> {
  const id = randomUUID();
  const worst = highestSeverity(parts.map((p) => p.contribution.severity));
  const ofUser = history.entity.type === 'user';
  // Rules of external tools can spell the name in their title.
  const rules = withoutNames(
    describeRules(parts.map((p) => p.row.ruleTitle)),
    ofUser ? spellingsOf(history.entity.value) : []
  );
  const gathered = spread(parts);
  // Times and addresses would lead to the detections, and these to the person.
  if (ofUser) gathered.text = `${parts.length} ${parts.length === 1 ? 'detection' : 'detections'}.`;
  if (partial) gathered.text = `At least ${gathered.text}`;
  const path = entityPath(history.entity, scope.projectId);
  // The link early: notices cut long descriptions.
  // Neither the score of a person nor who it is: every member reads this.
  const why = ofUser
    ? `The risk score of a user account reached its threshold. ${gathered.text} Owners and admins can see which account.`
    : `The risk score reached ${score} (threshold ${standing.threshold}). ${gathered.text} What made it: ${getFrontendUrl()}${path}`;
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
      metadata: {
        reason: 'risk_score',
        entityType: history.entity.type,
        ...(!ofUser && { entityPath: path }),
        riskCrossed: marker(history.entity),
      },
    })
    .execute();
  await noteInheritedLabel(trx, id, label);
  if (rows.length > 0 && (await claim(trx, scope, id, rows)).length !== rows.length) throw new RetryTransaction();
  await takeKeys(trx, scope, history.entity, id);
  return id;
}

/** Where the recovery job starts when it has nothing to go on from: a worker stopped, or has just started. */
const SWEEP_MS = 15 * 60_000;
/** However far behind, older ones are left to their next detection. */
const SWEEP_REACH_MS = 24 * 3_600_000;
/** One step (each entity is judged once in it), and how many an organization gets in one turn. */
const SWEEP_PAGE = 5_000;
const SWEEP_PAGES = 10;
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

/**
 * How far this process has read. The place kept in the database stays behind
 * while a computation is owed, so that a restart reads it again; the reading
 * goes on meanwhile. Only good while that place is the one it left.
 */
const readAhead = new Map<string, { kept: Cursor; read: Cursor }>();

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
  opts: { pages?: number; pageSize?: number } = {}
): Promise<{ organizationId: string; outcome: RiskOutcome }[]> {
  // One pass at a time, over all workers: the lock lasts as long as this transaction.
  return db.transaction().execute(async (lock) => {
    const { rows } = await sql<{ free: boolean }>`SELECT pg_try_advisory_xact_lock(hashtextextended('risk:sweep', 0)) AS free`.execute(lock);
    return rows[0].free ? sweepInTurn(before, opts) : [];
  });
}

/** The organization the next pass starts with, when the last one ran out of time. */
const TURN_KEY = 'risk_sweep_turn';

async function sweepInTurn(
  before: Date,
  opts: { pages?: number; pageSize?: number }
): Promise<{ organizationId: string; outcome: RiskOutcome }[]> {
  // tenant-scope-ok: finds the organizations that turned the score on, each one is then handled on its own
  const orgs = await sql<{ organization_id: string }>`
    SELECT s.organization_id FROM organization_detection_settings s
    JOIN organizations o ON o.id = s.organization_id AND o.deleted_at IS NULL
    WHERE s.entity_risk_enabled_at IS NOT NULL OR s.user_risk_enabled
    ORDER BY s.organization_id
  `.execute(db);
  forgetOld(before.getTime());
  const stored = await db.selectFrom('system_settings').select('value').where('key', '=', TURN_KEY).executeTakeFirst();
  const from = Math.max(0, orgs.rows.findIndex((o) => o.organization_id >= String(stored?.value ?? '')));
  const turns = [...orgs.rows.slice(from), ...orgs.rows.slice(0, from)].map((o) => o.organization_id);
  const end = limits.clock() + limits.passMs;
  const outcomes: { organizationId: string; outcome: RiskOutcome }[] = [];
  let next: string | null = null;
  for (const [i, organizationId] of turns.entries()) {
    const now = limits.clock();
    if (i > 0 && now >= end) {
      next = organizationId;
      break;
    }
    const until = now + Math.max(limits.orgMinMs, (end - now) / (turns.length - i));
    try {
      limits.served?.(organizationId, until);
      await sweepOrganization(organizationId, before, opts.pages ?? SWEEP_PAGES, opts.pageSize ?? SWEEP_PAGE, until, outcomes);
      await payOwed(organizationId, until, outcomes);
    } catch (error) {
      console.error(`[RiskScore] Organization ${organizationId} left for the next run:`, error);
    }
  }
  if (next === null) await db.deleteFrom('system_settings').where('key', '=', TURN_KEY).execute();
  else {
    const value = JSON.stringify(next);
    await db
      .insertInto('system_settings')
      .values({ key: TURN_KEY, value })
      .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
      .execute();
  }
  return outcomes;
}

/** The computations owed: the most severe first, then the oldest, while the share of sums lasts. */
async function payOwed(organizationId: string, until: number, outcomes: { organizationId: string; outcome: RiskOutcome }[]): Promise<void> {
  const mine = owed.get(organizationId);
  if (!mine?.size) return;
  const queue = [...mine.values()].sort((a, b) => b.rank - a.rank || a.since - b.since);
  for (const [i, wanted] of queue.entries()) {
    // At least one in every turn.
    if (i > 0 && limits.clock() >= until) return;
    // One at a time: evaluateRisk would order them again. Taken off first, so that one which is
    // not looked at any more (excluded, switched off) does not hold the recovery job back for ever.
    const name = [...mine].find(([, w]) => w === wanted)?.[0];
    if (!name || (cut.has(name) && shareLeft(organizationId, 'sums') <= 0)) continue;
    mine.delete(name);
    outcomes.push({ organizationId, outcome: await evaluateRisk(organizationId, wanted.ids, { sweep: true }) });
    // Still owed: it keeps how far back it goes.
    const again = mine.get(name);
    if (again) again.since = Math.min(again.since, wanted.since);
  }
}

async function sweepOrganization(
  organizationId: string,
  before: Date,
  pages: number,
  pageSize: number,
  until: number,
  outcomes: { organizationId: string; outcome: RiskOutcome }[]
): Promise<void> {
  let stored = await loadCursor(organizationId);
  const ahead = readAhead.get(organizationId);
  let cursor = ahead && ahead.kept.time === stored.time && ahead.kept.id === stored.id ? ahead.read : stored;
  const reach = before.getTime() - SWEEP_REACH_MS;
  if (!cursor.time || Date.parse(cursor.time) < reach) cursor = cursorAt(cursor.time ? reach : before.getTime() - SWEEP_MS);
  for (let page = 0; page < pages && (page === 0 || limits.clock() < until); page++) {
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
      .limit(pageSize)
      .execute();
    const outcome = await evaluateRisk(organizationId, recent.map((r) => r.id), { sweep: true, paged: true });
    outcomes.push({ organizationId, outcome });
    // What failed is read again.
    if (outcome.failed > 0) return;
    const last = recent[recent.length - 1];
    const caughtUp = recent.length < pageSize;
    cursor = caughtUp ? cursorAt(before.getTime() - SWEEP_OVERLAP_MS) : { time: last.at, id: last.id };
    // The place kept is not past a detection whose entity is still owed a computation.
    const waiting = oldestOwed(organizationId);
    const kept = waiting < Infinity && Date.parse(cursor.time!) >= waiting ? cursorAt(waiting - 1) : cursor;
    // Not moved on when a job asked to come back meanwhile, or another worker was here.
    if (!(await moveCursor(organizationId, stored, kept))) {
      readAhead.delete(organizationId);
      return;
    }
    stored = await loadCursor(organizationId);
    readAhead.set(organizationId, { kept: stored, read: cursor });
    if (caughtUp) return;
  }
}
