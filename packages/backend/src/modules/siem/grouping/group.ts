/**
 * Puts detections into incidents, one per attacker. Runs in the Sigma job
 * right after they are stored and, for the ones a crash left behind, in the
 * recovery job; both only ever touch `pending` rows. The detections of a key
 * change state in the same transaction as their incident, so whatever stops in
 * between leaves them `pending`. Locks: see store.ts.
 *
 * An incident opens with the detections that decided it and the newest ones
 * waiting for the same key. When there were more (one noisy address leaves
 * tens of thousands a day) the rest follows in batches: see backlog.ts.
 */
import { randomUUID } from 'node:crypto';
import { sql, type SqlBool } from 'kysely';
import type { Severity } from '@logtide/shared';
import { db } from '../../../database/connection.js';
import type { PendingNoticeRow } from '../../../database/types.js';
import { withIncidentActor } from '../../incidents/actor.js';
import { inheritedLabel, noteInheritedLabel } from '../../incidents/inherited-label.js';
import { isHashedValue } from './address.js';
import { crowdOf, describeRules, summarize, titleFor, withDetections } from './aggregate.js';
import { SOURCE_COLUMNS, sourceIdOf, sourceIdSql, type SourceColumns } from '../detection-source.js';
import { evaluateRisk } from '../risk/open.js';
import { noteBacklog, type Backlog } from './backlog.js';
import { campaignKey, isCampaignKey, isPublicAddressKey } from './key.js';
import {
  allowCompressedWrites,
  campaignable,
  DETECTION_COLUMNS,
  fileIntegrityOnly,
  giveKey,
  isActive,
  isMuted,
  liveKeys,
  liveKeyTakes,
  lockIncidents,
  lockName,
  lockNames,
  RetryTransaction,
  takesDetections,
  withRetries,
  type DetectionRow,
  type IncidentDbRow,
  type LiveKey,
  type Scope,
  type Trx,
  unplacedRows,
} from './store.js';
import {
  CAMPAIGN_ENTITIES,
  DAY_MS,
  ENTITIES_PER_INCIDENT,
  ENTITIES_PER_TRACE,
  HOUR_MS,
  isMoreSevere,
  OPENING_SEVERITIES,
  opensIncident,
  type CountedDetection,
} from './thresholds.js';

/** Detections looked at together arrived at most this far apart: only the recovery job sees more. */
const SLICE_MS = 10 * 60_000;
const COUNTED_ROWS = 2_000;
/**
 * Detections stored this long after the ones being decided count too: with
 * several workers the last to decide is not the one with the newest, and the
 * others already decided without it.
 */
const COUNTED_AFTER_MS = 5 * 60_000;
/** Detections already stored that join an incident in the transaction that opens it. */
const LINKED_AT_ONCE = 1_000;
/** Of the ones that do not fit, the loud ones go first: people are told the severity. */
const LOUD_AT_ONCE = 100;
const TRACES = 100;
/** An open campaign this many times as large as when people were told is news. */
const GROWTH = 10;
/** Past this age a chunk can be compressed. */
const COMPRESSED_AFTER_MS = 13 * DAY_MS;

export interface GroupingOutcome {
  opened: string[];
  updated: string[];
  /** Detections of a muted key: recorded, nobody is told. */
  muted: string[];
  /** Still `pending` because their group failed; the recovery job tries again. */
  failed: string[];
  /** Public addresses that joined, by incident. */
  addresses: Map<string, Set<string>>;
  /** Older detections still to be linked to what opened. */
  backlog: Backlog[];
}

const newOutcome = (): GroupingOutcome => ({
  opened: [],
  updated: [],
  muted: [],
  failed: [],
  addresses: new Map(),
  backlog: [],
});

/** A statement went over the limit of the pool. */
const isTooSlow = (error: unknown) => (error as { code?: string } | null)?.code === '57014';

export async function groupDetections(ids: string[], organizationId: string): Promise<GroupingOutcome> {
  const total = newOutcome();
  const rows = await loadPending(ids, organizationId);

  const slices = new Map<string, { scope: Scope; rows: DetectionRow[] }>();
  for (const row of rows) {
    const id = `${row.project_id}:${Math.floor(new Date(row.time).getTime() / SLICE_MS)}`;
    const slice = slices.get(id) ?? { scope: { organizationId, projectId: row.project_id }, rows: [] };
    slice.rows.push(row);
    slices.set(id, slice);
  }

  // In order of arrival: `rows` is sorted.
  for (const { scope, rows: slice } of slices.values()) {
    // `lean` decides on the new detections alone, whatever else is stored: a
    // database too slow to look back must still open what is critical now.
    const attempt = async (group: DetectionRow[], run: (lean: boolean) => Promise<Step>): Promise<Step> => {
      try {
        const step = await withRetries(() => run(false)).catch((error) => {
          if (!isTooSlow(error)) throw error;
          console.warn('[SiemGrouping] A statement was too slow, deciding on the new detections only');
          return withRetries(() => run(true));
        });
        if (step.backlog) total.backlog.push(step.backlog);
        if (step.opened) total.opened.push(step.opened);
        if (step.updated) total.updated.push(step.updated);
        total.muted.push(...(step.muted ?? []));
        const incidentId = step.opened ?? step.updated;
        if (incidentId && step.addresses?.length) {
          const known = total.addresses.get(incidentId) ?? new Set();
          for (const address of step.addresses) known.add(address);
          total.addresses.set(incidentId, known);
        }
        return step;
      } catch (error) {
        console.error(`[SiemGrouping] ${group.length} detections left for the recovery job:`, error);
        total.failed.push(...group.map((r) => r.id));
        return { done: group.map((r) => r.id) };
      }
    };

    const done = new Set<string>();
    let campaigns: DetectionRow[][];
    try {
      campaigns = await campaignCandidates(scope, slice);
    } catch (error) {
      console.error(`[SiemGrouping] ${slice.length} detections left for the recovery job:`, error);
      total.failed.push(...slice.map((r) => r.id));
      continue;
    }
    for (const group of campaigns) {
      const step = await attempt(group, (lean) => placeInCampaign(scope, group, lean));
      for (const id of step.done) done.add(id);
    }

    const byKey = new Map<string, DetectionRow[]>();
    for (const row of slice) {
      if (done.has(row.id) || row.grouping_key === null) continue;
      byKey.set(row.grouping_key, [...(byKey.get(row.grouping_key) ?? []), row]);
    }
    const each = byKey.size > 1 ? await settleMany(scope, byKey) : byKey;
    for (const [key, group] of each) await attempt(group, (lean) => placeByKey(scope, key, group, lean));
  }

  // The risk score looks at what was just stored, once rule grouping has placed it.
  try {
    const risk = await evaluateRisk(organizationId, ids);
    total.opened.push(...risk.opened);
    total.updated.push(...risk.updated);
    for (const [incidentId, addresses] of risk.addresses) {
      total.addresses.set(incidentId, new Set([...(total.addresses.get(incidentId) ?? []), ...addresses]));
    }
  } catch (error) {
    console.error('[SiemGrouping] Risk score left for the recovery job:', error);
  }

  total.opened = [...new Set(total.opened)];
  total.updated = [...new Set(total.updated)].filter((id) => !total.opened.includes(id));
  return total;
}

/** Outcome of one transaction; `done` are the detections nobody else has to look at. */
interface Step {
  done: string[];
  opened?: string;
  updated?: string;
  muted?: string[];
  addresses?: string[];
  backlog?: Backlog;
}

const publicAddresses = (rows: DetectionRow[]) => [
  ...new Set(
    rows
      .filter((r) => isPublicAddressKey(r.grouping_key) && !isHashedValue(r.primary_entity_value!))
      .map((r) => r.primary_entity_value!)
  ),
];

async function loadPending(ids: string[], organizationId: string, trx?: Trx): Promise<DetectionRow[]> {
  if (ids.length === 0) return [];
  return (trx ?? db)
    .selectFrom('detection_events')
    .select(DETECTION_COLUMNS)
    .where('organization_id', '=', organizationId)
    .where('grouping_state', '=', 'pending')
    .where('id', '=', sql<string>`ANY(${ids}::uuid[])`)
    .orderBy('time')
    .orderBy('id')
    .execute();
}

const arrival = (rows: DetectionRow[]) => {
  let [first, last] = [Infinity, -Infinity];
  for (const row of rows) {
    const time = new Date(row.time).getTime();
    first = Math.min(first, time);
    last = Math.max(last, time);
  }
  return { first: new Date(first), last: new Date(last) };
};

/** Same rows, read again inside a transaction that holds the lock. */
async function reload(trx: Trx, scope: Scope, group: DetectionRow[]): Promise<DetectionRow[]> {
  if (arrival(group).first.getTime() < Date.now() - COMPRESSED_AFTER_MS) await allowCompressedWrites(trx);
  return loadPending(group.map((r) => r.id), scope.organizationId, trx);
}

function transaction(run: (trx: Trx) => Promise<Step>): Promise<Step> {
  return withIncidentActor(db, { userId: null, reason: 'source_event' }, async (trx) => {
    await sql`SELECT set_config('lock_timeout', '20s', true)`.execute(trx);
    return run(trx);
  });
}

// ---------------------------------------------------------------------------
// Campaigns
// ---------------------------------------------------------------------------

/** Different keys each rule fired for around `to`, from an hour before, without the closed incidents. */
async function entitiesPerRule(executor: Trx | typeof db, scope: Scope, ruleIds: string[], to: Date) {
  const rows = await executor
    .selectFrom('detection_events as d')
    .leftJoin('incidents as i', 'i.id', 'd.incident_id')
    .select([sourceIdSql('d').as('rule_id'), sql<number>`count(DISTINCT d.grouping_key)::int`.as('entities')])
    .where('d.organization_id', '=', scope.organizationId)
    .where('d.project_id', scope.projectId === null ? 'is' : '=', scope.projectId)
    .where(sourceIdSql('d'), '=', sql<string>`ANY(${ruleIds}::uuid[])`)
    .where('d.time', '>', new Date(to.getTime() - HOUR_MS))
    .where('d.time', '<', new Date(to.getTime() + COUNTED_AFTER_MS))
    .where('d.severity', 'in', [...OPENING_SEVERITIES])
    .where(campaignable('d'))
    // One update on many machines is not a campaign.
    .where((eb) => eb.not(fileIntegrityOnly('d')))
    .where((eb) => eb.or([eb('d.incident_id', 'is', null), eb('i.status', 'in', ['open', 'investigating'])]))
    .groupBy(sourceIdSql('d'))
    .execute();
  return new Map(rows.map((r) => [r.rule_id, r.entities]));
}

/**
 * Ids of the detections somebody called a false positive with the campaign of
 * their rule: only for the keys it already held, so that a new attacker is
 * never hidden by the old ones.
 */
async function mutedWithCampaign(executor: Trx | typeof db, scope: Scope, rows: DetectionRow[], at: Date): Promise<Set<string>> {
  const keys = [...new Set(rows.map((r) => campaignKey(sourceIdOf(r))))];
  const campaigns = await executor
    .selectFrom('incident_grouping_keys as k')
    .innerJoin('incidents as i', 'i.id', 'k.incident_id')
    .select(['k.grouping_key', 'k.incident_id'])
    .where('k.organization_id', '=', scope.organizationId)
    .where('i.organization_id', '=', scope.organizationId)
    .where('k.project_id', scope.projectId === null ? 'is' : '=', scope.projectId)
    .where('k.grouping_key', '=', sql<string>`ANY(${keys}::text[])`)
    .where('k.muted_until', '>', at)
    .where('i.status', '=', 'false_positive')
    .execute();
  if (campaigns.length === 0) return new Set();
  const members = await executor
    .selectFrom('detection_events')
    .select(['incident_id', 'grouping_key'])
    .distinct()
    .where('organization_id', '=', scope.organizationId)
    .where('incident_id', 'in', campaigns.map((c) => c.incident_id!))
    .where('grouping_key', '=', sql<string>`ANY(${[...new Set(rows.map((r) => r.grouping_key!))]}::text[])`)
    .execute();
  const held = new Set(members.map((m) => `${m.incident_id}|${m.grouping_key}`));
  return new Set(
    rows
      .filter((r) =>
        campaigns.some(
          (c) => c.grouping_key === campaignKey(sourceIdOf(r)) && held.has(`${c.incident_id}|${r.grouping_key}`)
        )
      )
      .map((r) => r.id)
  );
}

const takesPart = (r: DetectionRow) =>
  isPublicAddressKey(r.grouping_key) || (r.grouping_key !== null && r.detector_id === null);

/**
 * Detections that may belong to a campaign, by rule: about an address, user or
 * host without an incident of its own, for a rule with a campaign (open or
 * muted) or with enough of them to start one. Read without locks to spare a
 * transaction per rule; placeInCampaign decides.
 */
async function campaignCandidates(scope: Scope, rows: DetectionRow[]): Promise<DetectionRow[][]> {
  const candidates = rows.filter(takesPart);
  if (candidates.length === 0) return [];
  const at = arrival(candidates).last;
  const own = await liveKeys(db, scope, [...new Set(candidates.map((r) => r.grouping_key!))]);
  const byRule = new Map<string, DetectionRow[]>();
  for (const row of candidates) {
    if (liveKeyTakes(own.get(row.grouping_key!), at)) continue;
    byRule.set(sourceIdOf(row), [...(byRule.get(sourceIdOf(row)) ?? []), row]);
  }
  if (byRule.size === 0) return [];

  const ruleIds = [...byRule.keys()];
  const [campaigns, muted, entities] = await Promise.all([
    liveKeys(db, scope, ruleIds.map(campaignKey)),
    mutedWithCampaign(db, scope, [...byRule.values()].flat(), at),
    entitiesPerRule(db, scope, ruleIds, at).catch((error) => {
      if (!isTooSlow(error)) throw error;
      return new Map(ruleIds.map((id) => [id, entitiesIn(byRule.get(id)!)]));
    }),
  ]);
  return ruleIds
    .filter((ruleId) => {
      const campaign = campaigns.get(campaignKey(ruleId));
      return (
        liveKeyTakes(campaign, at) ||
        byRule.get(ruleId)!.some((r) => muted.has(r.id)) ||
        (entities.get(ruleId) ?? 0) >= CAMPAIGN_ENTITIES
      );
    })
    .map((ruleId) => byRule.get(ruleId)!);
}

const entitiesIn = (rows: DetectionRow[]) =>
  new Set(rows.filter((r) => isOpening(r.severity)).map((r) => r.grouping_key)).size;

function placeInCampaign(scope: Scope, group: DetectionRow[], lean: boolean): Promise<Step> {
  const ruleId = sourceIdOf(group[0]);
  const key = campaignKey(ruleId);
  return transaction(async (trx) => {
    await lockNames(trx, [lockName(scope, key)]);
    const pending = await reload(trx, scope, group);
    if (pending.length === 0) return { done: group.map((r) => r.id) };
    const at = arrival(pending).last;
    const own = await liveKeys(trx, scope, [...new Set(pending.map((r) => r.grouping_key!))]);
    const free = pending.filter((r) => !liveKeyTakes(own.get(r.grouping_key!), at));
    const mutedIds = await mutedWithCampaign(trx, scope, free, at);
    const muted =
      mutedIds.size > 0 ? (await silence(trx, scope, free.filter((r) => mutedIds.has(r.id)))).muted : undefined;
    const rows = free.filter((r) => !mutedIds.has(r.id));
    if (rows.length === 0) return { done: [...mutedIds], muted };

    const live = (await liveKeys(trx, scope, [key])).get(key);
    if (liveKeyTakes(live, at)) {
      const incident = await lockTaker(trx, scope, key, live!, at);
      const step = await attach(trx, scope, incident, rows, { key: live, lean });
      return { ...step, done: [...step.done, ...mutedIds], muted };
    }

    const entities = lean ? entitiesIn(rows) : ((await entitiesPerRule(trx, scope, [ruleId], at)).get(ruleId) ?? 0);
    if (entities < CAMPAIGN_ENTITIES) return { done: [...mutedIds], muted };
    const waiting = lean ? null : await waitingFor(trx, scope, key, at);
    const step = await open(trx, scope, key, live, rows, waiting);
    return { ...step, done: [...step.done, ...mutedIds], muted };
  });
}

// ---------------------------------------------------------------------------
// One key
// ---------------------------------------------------------------------------

/**
 * Detections of a key, or of the rule of a campaign, that opened nothing yet
 * and the ones other jobs just stored: the newest ones, and whether there are
 * more.
 */
async function waitingFor(trx: Trx, scope: Scope, key: string, first: Date): Promise<Waiting> {
  const waiting = unplacedRows(trx, scope, key).where('time', '>', new Date(first.getTime() - DAY_MS));
  const rows = await waiting.limit(LINKED_AT_ONCE + 1).execute();
  if (rows.length <= LINKED_AT_ONCE) return { rows, more: false };
  const loud = await waiting.where('severity', 'in', ['critical', 'high']).limit(LOUD_AT_ONCE).execute();
  return { rows: withOwn(rows.slice(0, LINKED_AT_ONCE), loud), more: true };
}

interface Waiting {
  rows: DetectionRow[];
  more: boolean;
}

/** Keys looked at in one transaction; each takes a lock of a table all sessions share. */
const KEYS_AT_ONCE = 100;
const COUNTED_AT_ONCE = 20_000;

/**
 * Sets apart in one transaction the detections of many keys that open nothing,
 * which is most of them: a thousand invented names must not cost a thousand
 * transactions. Returns the keys that need a decision of their own.
 */
async function settleMany(scope: Scope, byKey: Map<string, DetectionRow[]>): Promise<Map<string, DetectionRow[]>> {
  const left = new Map(byKey);
  const keys = [...byKey.keys()];
  for (let i = 0; i < keys.length; i += KEYS_AT_ONCE) {
    const some = keys.slice(i, i + KEYS_AT_ONCE);
    try {
      const settled = await withRetries(() => settle(scope, some, some.flatMap((key) => byKey.get(key)!)));
      for (const key of settled) left.delete(key);
    } catch (error) {
      console.warn('[SiemGrouping] Keys not settled together, going one by one:', error);
    }
  }
  return left;
}

function settle(scope: Scope, keys: string[], group: DetectionRow[]): Promise<string[]> {
  return withIncidentActor(db, { userId: null, reason: 'source_event' }, async (trx) => {
    await sql`SELECT set_config('lock_timeout', '20s', true)`.execute(trx);
    await lockNames(trx, keys.map((key) => lockName(scope, key)));
    const pending = await reload(trx, scope, group);
    if (pending.length === 0) return keys;
    const { first, last } = arrival(pending);

    // A key with an incident or a mute, or a trace with an incident, is looked at alone.
    const special = new Set((await liveKeys(trx, scope, keys)).keys());
    const traces = await tracesWithIncident(trx, scope, pending, last);
    for (const row of pending) if (row.trace_id && traces.has(row.trace_id)) special.add(row.grouping_key!);

    const counted = await countedForKeys(trx, scope, keys, first, last, COUNTED_AT_ONCE);
    if (counted.length === COUNTED_AT_ONCE) return [];
    const byKey = new Map<string, CountedDetection[]>();
    for (const row of counted) byKey.set(row.grouping_key!, [...(byKey.get(row.grouping_key!) ?? []), countedRow(row)]);
    for (const [key, rows] of byKey) if (opensIncident(rows)) special.add(key);

    const rows = pending.filter((r) => !special.has(r.grouping_key!));
    if (rows.length > 0) await setApart(trx, scope, rows);
    return keys.filter((key) => !special.has(key));
  });
}

async function setApart(trx: Trx, scope: Scope, rows: DetectionRow[]): Promise<void> {
  const { first, last } = arrival(rows);
  await trx
    .updateTable('detection_events')
    .set({ grouping_state: 'apart' })
    .where('organization_id', '=', scope.organizationId)
    .where('id', '=', sql<string>`ANY(${rows.map((r) => r.id)}::uuid[])`)
    .where('time', '>=', first)
    .where('time', '<', new Date(last.getTime() + 1))
    .where('grouping_state', '=', 'pending')
    .execute();
}

async function tracesWithIncident(trx: Trx, scope: Scope, rows: DetectionRow[], at: Date): Promise<Set<string>> {
  const traces = [...new Set(rows.flatMap((r) => r.trace_id ?? []))];
  if (traces.length === 0) return new Set();
  const found = await trx
    .selectFrom('detection_events')
    .select('trace_id')
    .distinct()
    .where('organization_id', '=', scope.organizationId)
    .where('project_id', scope.projectId === null ? 'is' : '=', scope.projectId)
    .where('trace_id', '=', sql<string>`ANY(${traces}::text[])`)
    .where('time', '>', new Date(at.getTime() - DAY_MS))
    .where('grouping_state', '=', 'grouped')
    .execute();
  return new Set(found.map((r) => r.trace_id!));
}

function placeByKey(scope: Scope, key: string, group: DetectionRow[], lean: boolean): Promise<Step> {
  return transaction(async (trx) => {
    await lockNames(trx, [lockName(scope, key)]);
    const pending = await reload(trx, scope, group);
    const done = group.map((r) => r.id);
    if (pending.length === 0) return { done };
    const { first, last } = arrival(pending);

    const live = (await liveKeys(trx, scope, [key])).get(key);
    if (liveKeyTakes(live, last)) {
      const incident = await lockTaker(trx, scope, key, live!, last);
      return attach(trx, scope, incident, pending, { key: live, lean });
    }

    // The ones muted with a campaign were silenced with it.
    const mutedRows = pending.filter((r) => isMuted(live, sourceIdOf(r), last));
    const muted = mutedRows.length > 0 ? (await silence(trx, scope, mutedRows)).muted : undefined;
    const rows = pending.filter((r) => !mutedRows.includes(r));
    if (rows.length === 0) return { done, muted };

    // The decision reads counts only: a busy key has far more detections than it needs.
    const linked = lean ? null : await incidentOfTrace(trx, scope, rows, last);
    if (linked) {
      await giveKey(trx, scope, key, linked.id, {
        created: new Date(linked.created_at),
        lastDetection: last,
        byAnalyst: false,
      });
      const waiting = await waitingFor(trx, scope, key, first);
      const backlog = waiting.more ? { scope, key, incidentId: linked.id, upTo: new Date().toISOString() } : undefined;
      if (backlog) await noteBacklog(trx, backlog);
      return { ...(await attach(trx, scope, linked, withOwn(rows, waiting.rows))), muted, backlog };
    }

    const counted = lean ? rows : await countedForKeys(trx, scope, [key], first, last, COUNTED_ROWS);
    if (opensIncident(counted.map(countedRow).filter((d) => !isMuted(live, d.ruleId, last)))) {
      const waiting = lean ? null : await waitingFor(trx, scope, key, first);
      return { ...(await open(trx, scope, key, live, rows, waiting)), muted };
    }

    await setApart(trx, scope, rows);
    return { done, muted };
  });
}

/** Own rows first, then the others that were waiting. */
function withOwn(own: DetectionRow[], waiting: DetectionRow[]): DetectionRow[] {
  const mine = new Set(own.map((r) => r.id));
  return [...own, ...waiting.filter((r) => !mine.has(r.id))];
}

const isOpening = (severity: Severity) => (OPENING_SEVERITIES as readonly Severity[]).includes(severity);

const countedRow = (
  d: Pick<DetectionRow, 'time' | 'severity' | 'incident_id' | keyof SourceColumns> & { passive?: SqlBool }
): CountedDetection => ({
  time: new Date(d.time),
  severity: d.severity,
  ruleId: sourceIdOf(d),
  placed: d.incident_id !== null,
  immediate: d.detector_id !== null,
  passive: !!d.passive,
});

function countedForKeys(trx: Trx, scope: Scope, keys: string[], first: Date, last: Date, limit: number) {
  return trx
    .selectFrom('detection_events as d')
    .leftJoin('incidents as i', 'i.id', 'd.incident_id')
    .select(['d.time', 'd.severity', 'd.sigma_rule_id', 'd.detector_id', 'd.external_rule_id', 'd.incident_id', 'd.grouping_key'])
    .select(fileIntegrityOnly('d').as('passive'))
    .where('d.organization_id', '=', scope.organizationId)
    .where('d.project_id', scope.projectId === null ? 'is' : '=', scope.projectId)
    .where('d.grouping_key', '=', sql<string>`ANY(${keys}::text[])`)
    .where('d.time', '>', new Date(first.getTime() - HOUR_MS))
    .where('d.time', '<', new Date(last.getTime() + COUNTED_AFTER_MS))
    .where((eb) => eb.or([eb('d.severity', 'in', [...OPENING_SEVERITIES]), eb('d.detector_id', 'is not', null)]))
    .where((eb) => eb.or([eb('d.incident_id', 'is', null), eb('i.status', 'in', ['open', 'investigating'])]))
    .orderBy('d.time', 'desc')
    .limit(limit)
    .execute();
}

/**
 * The incident another entity of the same trace is in, locked. The trace id
 * comes from the client: it joins a few entities per trace and in all, never a
 * campaign, and never takes a detection away from an incident of its own.
 */
async function incidentOfTrace(trx: Trx, scope: Scope, rows: DetectionRow[], at: Date): Promise<IncidentDbRow | null> {
  const traces = [...new Set(rows.map((r) => r.trace_id))].filter((t): t is string => !!t).slice(-TRACES);
  if (traces.length === 0) return null;
  const candidate = (id?: string) =>
    trx
      .selectFrom('detection_events as d')
      .innerJoin('incidents as i', 'i.id', 'd.incident_id')
      .select(['i.id', 'd.trace_id'])
      .where('d.organization_id', '=', scope.organizationId)
      .where('i.organization_id', '=', scope.organizationId)
      .where('d.project_id', scope.projectId === null ? 'is' : '=', scope.projectId)
      .where('d.trace_id', '=', sql<string>`ANY(${traces}::text[])`)
      .where('d.time', '>', new Date(at.getTime() - DAY_MS))
      .where('d.grouping_state', '=', 'grouped')
      .where('i.source', '=', 'sigma')
      .$if(id !== undefined, (q) => q.where('i.id', '=', id!))
      .where('i.status', 'in', ['open', 'investigating'])
      .where(
        sql<SqlBool>`NOT EXISTS (SELECT 1 FROM incident_grouping_keys k WHERE k.incident_id = i.id AND k.grouping_key LIKE 'campaign:%')`
      )
      .where(
        sql<SqlBool>`(SELECT count(*) FROM incident_grouping_keys k WHERE k.incident_id = i.id AND k.released_at IS NULL) < ${ENTITIES_PER_INCIDENT}`
      )
      .groupBy(['i.id', 'd.trace_id'])
      .having(sql<SqlBool>`count(DISTINCT d.grouping_key) < ${ENTITIES_PER_TRACE}`)
      .orderBy(sql`max(d.time)`, 'desc')
      .limit(1)
      .executeTakeFirst();

  const found = await candidate();
  if (!found) return null;
  const incident = (await lockIncidents(trx, scope.organizationId, [found.id])).get(found.id);
  // Asked again now that nobody else can add an entity to it or close it.
  if (!incident || !(await candidate(incident.id))) throw new RetryTransaction();
  const clocks = { created_at: incident.created_at, last_detection_at: incident.last_event_at };
  return takesDetections(clocks, incident, at) ? incident : null;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** Locks the incident of a live key; starts again when an analyst closed, merged or moved it meanwhile. */
async function lockTaker(trx: Trx, scope: Scope, key: string, live: LiveKey, at: Date): Promise<IncidentDbRow> {
  const incident = (await lockIncidents(trx, scope.organizationId, [live.incident_id!])).get(live.incident_id!);
  const now = (await liveKeys(trx, scope, [key])).get(key);
  if (!incident || now?.incident_id !== incident.id || !takesDetections(now, incident, at)) throw new RetryTransaction();
  return incident;
}

async function silence(trx: Trx, scope: Scope, rows: DetectionRow[]): Promise<Step> {
  const { first, last } = arrival(rows);
  const silenced = await trx
    .updateTable('detection_events')
    .set({ grouping_state: 'apart', grouping_key: null })
    .where('organization_id', '=', scope.organizationId)
    .where('id', 'in', rows.map((r) => r.id))
    .where('time', '>=', first)
    .where('time', '<', new Date(last.getTime() + 1))
    .where('grouping_state', '=', 'pending')
    .returning('id')
    .execute();
  const ids = silenced.map((r) => r.id);
  return { done: rows.map((r) => r.id), muted: ids };
}

/** Links the rows nobody else linked in the meantime, and returns those. */
export async function claim(trx: Trx, scope: Scope, incidentId: string, rows: DetectionRow[]): Promise<DetectionRow[]> {
  const { first, last } = arrival(rows);
  const taken = await trx
    .updateTable('detection_events')
    .set({ incident_id: incidentId, grouping_state: 'grouped' })
    .where('organization_id', '=', scope.organizationId)
    .where('id', '=', sql<string>`ANY(${rows.map((r) => r.id)}::uuid[])`)
    .where('time', '>=', first)
    .where('time', '<', new Date(last.getTime() + 1))
    .where('incident_id', 'is', null)
    .where('grouping_state', 'in', ['pending', 'apart'])
    .returning('id')
    .execute();
  const ids = new Set(taken.map((r) => r.id));
  return rows.filter((r) => ids.has(r.id));
}

const isLoud = (severity: Severity) => severity === 'critical' || severity === 'high';

function titlesByCount(rows: DetectionRow[]): string[] {
  const rules = new Map<string, { title: string; severity: Severity; count: number }>();
  for (const row of rows) {
    const id = sourceIdOf(row);
    const rule = rules.get(id) ?? { title: row.rule_title, severity: row.severity, count: 0 };
    rule.count++;
    rules.set(id, rule);
  }
  return [...rules.values()]
    .sort((a, b) =>
      a.severity === b.severity ? b.count - a.count : isMoreSevere(a.severity, b.severity) ? -1 : 1
    )
    .map((r) => r.title);
}

async function open(
  trx: Trx,
  scope: Scope,
  key: string,
  previous: LiveKey | undefined,
  own: DetectionRow[],
  /** Null when it was not looked up. */
  waiting: Waiting | null
): Promise<Step> {
  const id = randomUUID();
  const rows = withOwn(own, waiting?.rows ?? []);
  const facts = summarize(rows);
  const campaign = isCampaignKey(key) ? crowdOf(rows) : null;
  const publicAddress = isPublicAddressKey(key);
  const traces = new Set(rows.map((r) => r.trace_id));
  const notice: PendingNoticeRow = { id: randomUUID(), kind: 'opened' };
  const label = await inheritedLabel(trx, scope.organizationId, [{ from: 'previous', ids: [previous?.incident_id] }]);
  await trx
    .insertInto('incidents')
    .values({
      id,
      organization_id: scope.organizationId,
      project_id: scope.projectId,
      title: titleFor(own[0], { campaign, publicAddress }),
      description: describeRules(titlesByCount(rows)),
      status: 'open',
      source: 'sigma',
      trace_id: traces.size === 1 ? [...traces][0] : null,
      detection_count: rows.length,
      previous_incident_id: previous?.incident_id ?? null,
      tlp: label?.tlp ?? null,
      pending_notice: JSON.stringify(notice),
      ...facts,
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
      metadata: { reason: 'source_event', ...(previous?.incident_id && { previousIncidentId: previous.incident_id }) },
    })
    .execute();
  await noteInheritedLabel(trx, id, label);

  const taken = await claim(trx, scope, id, rows);
  if (taken.length !== rows.length) throw new RetryTransaction();
  await giveKey(trx, scope, key, id, { created: new Date(), lastDetection: facts.last_event_at, byAnalyst: false });
  const backlog = !waiting || waiting.more ? { scope, key, incidentId: id, upTo: new Date().toISOString() } : undefined;
  if (backlog) await noteBacklog(trx, backlog);
  return { done: taken.map((r) => r.id), opened: id, addresses: publicAddresses(taken), backlog };
}

export async function attach(
  trx: Trx,
  scope: Scope,
  incident: IncidentDbRow,
  rows: DetectionRow[],
  opts: {
    key?: LiveKey;
    /** The database is slow: leave out what only makes the page nicer. */
    lean?: boolean;
    /** Old detections catching up: nothing new to tell, unless they raise the severity people were told. */
    silent?: boolean;
  } = {}
): Promise<Step> {
  const { key } = opts;
  const ruleIds = [...new Set(rows.map(sourceIdOf))];
  const seen = await sql<{ id: string }>`
    SELECT r.id FROM unnest(${ruleIds}::uuid[]) AS r(id)
    WHERE EXISTS (
      SELECT 1 FROM detection_events d
      WHERE d.incident_id = ${incident.id} AND d.organization_id = ${scope.organizationId} AND ${sourceIdSql('d')} = r.id
    )`.execute(trx);
  const known = new Set(seen.rows.map((r) => r.id));

  const taken = await claim(trx, scope, incident.id, rows);
  const done = rows.map((r) => r.id);
  if (taken.length === 0) return { done };

  const set = withDetections(incident, taken);
  const newRules = taken.filter((r) => !known.has(sourceIdOf(r)));
  if (newRules.length > 0 && !opts.lean) {
    const description = await refreshedDescription(trx, scope, incident);
    if (description) set.description = description;
  }
  const grownFrom = key && isCampaignKey(key.grouping_key) ? growthOf(incident, taken.length) : undefined;
  // What catches up was there when people were told.
  if (opts.silent && incident.notified_count !== null) set.notified_count = incident.notified_count + taken.length;
  const loud = titlesByCount(newRules.filter((r) => isLoud(r.severity)));
  const news = opts.silent ? { rules: [], grownFrom: undefined } : { rules: loud, grownFrom };
  if ((set.severity || news.rules.length > 0 || news.grownFrom !== undefined) && isActive(incident.status)) {
    const from = set.severity ? incident.severity : undefined;
    set.pending_notice = JSON.stringify(mergedNotice(incident, from, news.rules, news.grownFrom));
  }
  await trx
    .updateTable('incidents')
    .set(set)
    .where('id', '=', incident.id)
    .where('organization_id', '=', scope.organizationId)
    .execute();
  if (key) {
    await trx
      .updateTable('incident_grouping_keys')
      .set({ last_detection_at: arrival(taken).last })
      .where('id', '=', key.id)
      .where('organization_id', '=', scope.organizationId)
      .execute();
  }
  return { done, updated: incident.id, addresses: publicAddresses(taken) };
}

/**
 * How many detections a campaign had when people were last told, once it is
 * worth telling again: ten times as many, or a day later and still growing.
 */
function growthOf(incident: IncidentDbRow, added: number): number | undefined {
  const { notified_count: told, notified_at: at, pending_notice: waiting } = incident;
  if (told === null || at === null || waiting?.grownFrom !== undefined) return undefined;
  const tenfold = incident.detection_count + added >= GROWTH * Math.max(1, told);
  return tenfold || Date.now() - new Date(at).getTime() >= DAY_MS ? told : undefined;
}

/** One notice per incident waits at a time; what happens meanwhile is added to it. */
function mergedNotice(
  incident: IncidentDbRow,
  severityFrom: Severity | undefined,
  rules: string[],
  grownFrom: number | undefined
): PendingNoticeRow {
  const waiting = incident.pending_notice;
  if (waiting?.kind === 'opened') return waiting;
  return {
    // A new id: the notice says more than one that may already be queued.
    id: randomUUID(),
    kind: 'updated',
    ...((waiting?.severityFrom ?? severityFrom) && { severityFrom: waiting?.severityFrom ?? severityFrom }),
    rules: [...new Set([...(waiting?.rules ?? []), ...rules])].slice(0, 20),
    ...((waiting?.grownFrom ?? grownFrom) !== undefined && { grownFrom: waiting?.grownFrom ?? grownFrom }),
    ...(waiting?.held && { held: true }),
  };
}

/** True for a description nobody but its author changes: written by hand, or the explanation of the score. */
export async function keepsDescription(trx: Trx, incidentId: string): Promise<boolean> {
  const edited = await trx
    .selectFrom('incident_history')
    .select('id')
    .where('incident_id', '=', incidentId)
    .where((eb) =>
      eb.or([
        eb('action', '=', 'description_change'),
        // Written by hand, or by the score, whose explanation stays.
        eb.and([
          eb('action', '=', 'created'),
          eb.or([eb('user_id', 'is not', null), sql<boolean>`metadata ->> 'reason' = 'risk_score'`]),
        ]),
      ])
    )
    .limit(1)
    .executeTakeFirst();
  return edited !== undefined;
}

/** Null when the description stays as it is. */
async function refreshedDescription(trx: Trx, scope: Scope, incident: IncidentDbRow): Promise<string | null> {
  if (await keepsDescription(trx, incident.id)) return null;
  const rules = await trx
    .selectFrom('detection_events')
    .select([sql<string>`max(rule_title)`.as('title')])
    .where('organization_id', '=', scope.organizationId)
    .where('incident_id', '=', incident.id)
    .groupBy([...SOURCE_COLUMNS])
    .orderBy(sql`max(CASE severity WHEN 'critical' THEN 5 WHEN 'high' THEN 4 WHEN 'medium' THEN 3 WHEN 'low' THEN 2 ELSE 1 END)`, 'desc')
    .orderBy(sql`count(*)`, 'desc')
    .execute();
  return rules.length > 0 ? describeRules(rules.map((r) => r.title)) : null;
}
