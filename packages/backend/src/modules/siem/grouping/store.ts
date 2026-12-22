/**
 * Shared pieces of grouping: scopes, locks and the rows both the job and the
 * analyst actions read. Imports nothing from queue/.
 *
 * Locks, always taken in this order inside one transaction:
 *   1. the advisory lock of each key (sorted), for whoever decides which
 *      incident a key feeds;
 *   2. the incident rows (sorted by id), for whoever changes the detections,
 *      the keys or the status of an incident.
 * Whoever read an incident id before locking it reads it again afterwards. A
 * deadlock or a lock timeout only means "run the transaction again".
 */
import { sql, type ExpressionBuilder, type Kysely, type Selectable, type SqlBool, type Transaction } from 'kysely';
import type { IncidentStatus } from '@logtide/shared';
import type { Database, DetectionEventsTable, IncidentGroupingKeysTable, IncidentsTable } from '../../../database/types.js';
import { fromSources, SOURCE_COLUMNS } from '../detection-source.js';
import { ruleOfCampaign } from './key.js';
import { JOIN_WITHIN_MS, MAX_AGE_MS } from './thresholds.js';

export type Trx = Transaction<Database>;
export type IncidentDbRow = Selectable<IncidentsTable>;
export type KeyRow = Selectable<IncidentGroupingKeysTable>;

/** Keys are unique per organization and project (null = detections without a project). */
export interface Scope {
  organizationId: string;
  projectId: string | null;
}

export const DETECTION_COLUMNS = [
  'id', 'time', 'log_time', 'project_id', ...SOURCE_COLUMNS, 'rule_title', 'severity', 'service', 'trace_id',
  'mitre_tactics', 'mitre_techniques', 'entities', 'primary_entity_type', 'primary_entity_value',
  'grouping_state', 'grouping_key', 'incident_id',
] as const satisfies readonly (keyof DetectionEventsTable)[];

export type DetectionRow = Pick<Selectable<DetectionEventsTable>, (typeof DETECTION_COLUMNS)[number]>;

/** Thrown inside a transaction to roll it back and run it again on fresh data. */
export class RetryTransaction extends Error {}

const RETRY_CODES = new Set([
  '40P01', // deadlock
  '40001', // serialization failure
  '55P03', // lock timeout
  '23505', // another transaction took the key first
  '23503', // the previous incident was deleted meanwhile
]);

export async function withRetries<T>(run: () => Promise<T>, attempts = 6): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const again = error instanceof RetryTransaction || RETRY_CODES.has((error as { code?: string } | null)?.code ?? '');
      if (!again || attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt + Math.random() * 40));
    }
  }
}

export function lockName(scope: Scope, key: string): string {
  return `siem:${scope.organizationId}:${scope.projectId ?? 'none'}:${key}`;
}

export async function lockNames(trx: Trx, names: string[]): Promise<void> {
  // One by one: the order of a set-returning lock call is up to the planner.
  for (const name of [...new Set(names)].sort()) {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`.execute(trx);
  }
}

/** Detections older than two weeks sit in compressed chunks, see compressed-writes.ts. */
export async function allowCompressedWrites(trx: Trx): Promise<void> {
  await sql`SELECT set_config('enable_bitmapscan', 'off', true), set_config('enable_seqscan', 'on', true),
    set_config('enable_indexscan', 'on', true),
    set_config('timescaledb.max_tuples_decompressed_per_dml_transaction', '0', true)`.execute(trx);
}

export function inProject<T extends 'detection_events' | 'incident_grouping_keys'>(projectId: string | null) {
  return (eb: ExpressionBuilder<Database, T>) =>
    (projectId === null
      ? eb('project_id' as never, 'is', null as never)
      : eb('project_id' as never, '=', projectId as never)) as ReturnType<typeof eb.val<SqlBool>>;
}

/**
 * Detections a campaign can take. One user is one incident for a detector
 * (impossible travel), so only its addresses count.
 */
export function campaignable(table?: string) {
  const column = (name: string) => sql.ref(table ? `${table}.${name}` : name);
  return sql<SqlBool>`(${column('grouping_key')} LIKE 'ip:%' OR (${column('grouping_key')} IS NOT NULL AND ${column('detector_id')} IS NULL))`;
}

/**
 * A file that changed, as Wazuh reports it. It counts with others but opens
 * nothing alone, for one machine or for many. Raised to high or critical by
 * whoever runs Wazuh, it opens like any other.
 */
export function fileIntegrityOnly(table: string) {
  const column = (name: string) => sql.ref(`${table}.${name}`);
  return sql<boolean>`(${column('external_rule_id')} IS NOT NULL AND ${column('severity')} IN ('medium', 'low', 'informational')
    AND coalesce(${column('matched_fields')} ->> 'wazuh_group' = 'syscheck', false))`;
}

/**
 * Detections of a key without an incident, newest first. For the key of a
 * campaign: the ones of its rule, about anybody, that opened nothing.
 */
export function unplacedRows(trx: Kysely<Database>, scope: Scope, key: string) {
  const ruleId = ruleOfCampaign(key);
  const query = trx
    .selectFrom('detection_events')
    .select(DETECTION_COLUMNS)
    .where('organization_id', '=', scope.organizationId)
    .where('project_id', scope.projectId === null ? 'is' : '=', scope.projectId)
    .where('incident_id', 'is', null)
    .orderBy('time', 'desc');
  return ruleId === null
    ? query.where('grouping_key', '=', key).where('grouping_state', 'in', ['apart', 'pending'])
    : query.where(fromSources([ruleId])).where(campaignable()).where('grouping_state', '=', 'apart');
}

export function isActive(status: IncidentStatus): boolean {
  return status === 'open' || status === 'investigating';
}

/** The live row of each key, with the incident it feeds (not locked). */
export async function liveKeys(db: Kysely<Database>, scope: Scope, keys: string[]) {
  if (keys.length === 0) return new Map<string, LiveKey>();
  const rows = await db
    .selectFrom('incident_grouping_keys')
    .leftJoin('incidents', 'incidents.id', 'incident_grouping_keys.incident_id')
    .selectAll('incident_grouping_keys')
    .select([
      'incidents.status as incident_status',
      'incidents.created_at as incident_created_at',
      'incidents.last_event_at as incident_last_event_at',
    ])
    .where('incident_grouping_keys.organization_id', '=', scope.organizationId)
    .where('incident_grouping_keys.project_id', scope.projectId === null ? 'is' : '=', scope.projectId)
    .where('incident_grouping_keys.grouping_key', '=', sql<string>`ANY(${keys}::text[])`)
    .where('incident_grouping_keys.released_at', 'is', null)
    .execute();
  return new Map(rows.map((r) => [r.grouping_key, r as LiveKey]));
}

export type LiveKey = KeyRow & {
  incident_status: IncidentStatus | null;
  incident_created_at: Date | null;
  incident_last_event_at: Date | null;
};

const ms = (value: Date | string) => new Date(value).getTime();

/**
 * True when a detection that arrived at `at` still joins the incident of the
 * key: active, less than a day since the last detection, less than a week old.
 * An analyst who gives a key to an incident starts both clocks again.
 */
export function takesDetections(
  key: Pick<KeyRow, 'created_at' | 'last_detection_at'>,
  incident: { status: IncidentStatus; created_at: Date | string; last_event_at: Date | string },
  at: Date
): boolean {
  return (
    isActive(incident.status) &&
    at.getTime() - Math.max(ms(incident.last_event_at), ms(key.last_detection_at)) < JOIN_WITHIN_MS &&
    at.getTime() - Math.max(ms(incident.created_at), ms(key.created_at)) < MAX_AGE_MS
  );
}

export function liveKeyTakes(key: LiveKey | undefined, at: Date): boolean {
  return (
    key !== undefined &&
    key.incident_status !== null &&
    takesDetections(
      key,
      { status: key.incident_status, created_at: key.incident_created_at!, last_event_at: key.incident_last_event_at! },
      at
    )
  );
}

export function isMuted(key: Pick<KeyRow, 'muted_until' | 'muted_rule_ids'> | undefined, ruleId: string, at: Date): boolean {
  return (
    !!key?.muted_until &&
    ms(key.muted_until) > at.getTime() &&
    (key.muted_rule_ids === null || key.muted_rule_ids.includes(ruleId))
  );
}

export async function lockIncidents(trx: Trx, organizationId: string, ids: string[]): Promise<Map<string, IncidentDbRow>> {
  if (ids.length === 0) return new Map();
  const rows = await trx
    .selectFrom('incidents')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('id', 'in', [...new Set(ids)])
    .orderBy('id')
    .forUpdate()
    .execute();
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * Makes `incidentId` the one a key feeds. The caller holds the lock of the key
 * and of the incident. `created` and `lastDetection` start the clocks of
 * takesDetections. A choice of an analyst ends the silence of the key.
 */
export async function giveKey(
  trx: Trx,
  scope: Scope,
  key: string,
  incidentId: string,
  opts: { created: Date; lastDetection: Date; byAnalyst: boolean }
): Promise<void> {
  const clocks = { created_at: opts.created, last_detection_at: opts.lastDetection };
  const live = (await liveKeys(trx, scope, [key])).get(key);
  if (live?.incident_id === incidentId) {
    await trx
      .updateTable('incident_grouping_keys')
      .set({ ...clocks, ...(opts.byAnalyst && { muted_until: null, muted_rule_ids: null }) })
      .where('id', '=', live.id)
      .where('organization_id', '=', scope.organizationId)
      .execute();
    return;
  }
  if (live) {
    const released = await trx
      .updateTable('incident_grouping_keys')
      .set({ released_at: sql`now()` })
      .where('id', '=', live.id)
      .where('organization_id', '=', scope.organizationId)
      .where('incident_id', live.incident_id === null ? 'is' : '=', live.incident_id)
      .executeTakeFirst();
    if (Number(released.numUpdatedRows) !== 1) throw new RetryTransaction();
  }
  await trx
    .insertInto('incident_grouping_keys')
    .values({
      organization_id: scope.organizationId,
      project_id: scope.projectId,
      grouping_key: key,
      incident_id: incidentId,
      ...clocks,
      muted_until: opts.byAnalyst ? null : (live?.muted_until ?? null),
      muted_rule_ids: opts.byAnalyst ? null : (live?.muted_rule_ids ?? null),
    })
    .execute();
}
