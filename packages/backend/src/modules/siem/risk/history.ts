/**
 * Everything the score of an entity is computed from: its stored detections of
 * the last 14 days, when somebody reset it and when its incidents closed. Read
 * again every time, nothing of the score is stored.
 *
 * What counts: security detections that rule grouping was allowed to use. A
 * muted, quiet or test detection has neither a key nor an incident, and so
 * does one whose incident was deleted; a detector that opens no incident and
 * an anomaly of log volume are left out the same way; external monitoring
 * tools record no detections. A false positive counts nothing.
 */
import { sql, type Kysely } from 'kysely';
import type { IncidentStatus, Severity } from '@logtide/shared';
import type { Database, DetectionEntityRow } from '../../../database/types.js';
import { sourceIdOf, sourceOf, type DetectionSource } from '../detection-source.js';
import { publicAddressKey, riskKey } from '../grouping/key.js';
import { MUTE_MS } from '../grouping/thresholds.js';
import { HISTORY_HOURS } from './score.js';
import type { EntityType, ScoredDetection } from './types.js';

const HOUR_MS = 3_600_000;
/** Newest detections read for one computation; only an entity far past any threshold has more. */
export const MAX_HISTORY = 20_000;

export interface EntityRef {
  type: EntityType;
  value: string;
}

export const entityId = (entity: EntityRef) => `${entity.type}:${entity.value}`;

/** The entities of a detection that are scored: public addresses, hosts, users. */
export function scoredEntities(entities: DetectionEntityRow[] | null): EntityRef[] {
  return (entities ?? []).flatMap((e) =>
    e.type === 'user' || e.type === 'host' || (e.type === 'ip' && e.isPublicIp)
      ? [{ type: e.type as EntityType, value: e.value }]
      : []
  );
}

export interface HistoryRow {
  detection: ScoredDetection;
  ruleTitle: string;
  service: string;
  source: DetectionSource;
  groupingKey: string | null;
  primary: string;
  entities: DetectionEntityRow[] | null;
  incidentId: string | null;
  incident: IncidentFacts | null;
}

export interface IncidentFacts {
  status: IncidentStatus;
  source: string;
  createdAt: Date;
  resolvedAt: Date | null;
  /** When it was last marked a false positive, if that is what it is now. */
  dismissedAt: Date | null;
  merged: boolean;
}

/** From the history, which the database writes at every status change. */
const DISMISSED_AT = sql<Date | null>`CASE WHEN i.status = 'false_positive' THEN coalesce(
  (SELECT max(h.created_at) FROM incident_history h
   WHERE h.incident_id = i.id AND h.action = 'status_change' AND h.new_value = 'false_positive'),
  i.updated_at) END`;

/**
 * Detections of the window, newest first. With `entities`, only the ones that
 * name one of them (served by the index on `entities`; the window is never
 * compressed, chunks are compressed once all they hold is older than it).
 */
export async function loadHistory(
  executor: Kysely<Database>,
  opts: {
    organizationId: string;
    projectIds?: (string | null)[];
    entities?: EntityRef[];
    at: Date;
    windowMs?: number;
    limit?: number;
    offset?: number;
  }
): Promise<ProjectHistoryRow[]> {
  let query = executor
    .selectFrom('detection_events as d')
    .leftJoin('incidents as i', (join) =>
      join.onRef('i.id', '=', 'd.incident_id').on('i.organization_id', '=', opts.organizationId)
    )
    .select([
      'd.id', 'd.time', 'd.log_time', 'd.severity', 'd.rule_title', 'd.service', 'd.mitre_tactics', 'd.entities',
      'd.grouping_key', 'd.incident_id', 'd.primary_entity_type', 'd.primary_entity_value',
      'd.sigma_rule_id', 'd.detector_id', 'd.external_rule_id',
      'i.status as incident_status', 'i.source as incident_source', 'i.created_at as incident_created_at',
      'i.resolved_at as incident_resolved_at', 'i.merged_into_incident_id as incident_merged',
    ])
    .select(DISMISSED_AT.as('incident_dismissed_at'))
    .where('d.organization_id', '=', opts.organizationId)
    .where('d.time', '>', new Date(opts.at.getTime() - (opts.windowMs ?? HISTORY_HOURS * HOUR_MS)))
    .where('d.category', '=', 'security')
    .where('d.grouping_state', 'is not', null)
    .where((eb) => eb.or([eb('d.grouping_key', 'is not', null), eb('d.incident_id', 'is not', null)]));

  if (opts.projectIds) {
    const ids = opts.projectIds.filter((id): id is string => id !== null);
    const none = opts.projectIds.includes(null);
    query = query.where((eb) =>
      eb.or([
        eb('d.project_id', '=', sql<string>`ANY(${ids}::uuid[])`),
        ...(none ? [eb('d.project_id', 'is', null)] : []),
      ])
    );
  }
  if (opts.entities) {
    const wanted = opts.entities.map((e) => JSON.stringify([{ type: e.type, value: e.value }]));
    query = query.where((eb) => eb.or(wanted.map((json) => sql<boolean>`d.entities @> ${json}::jsonb`)));
  }

  const rows = await query
    .select('d.project_id')
    .orderBy('d.time', 'desc')
    .orderBy('d.id')
    .limit(opts.limit ?? MAX_HISTORY)
    .offset(opts.offset ?? 0)
    .execute();

  return rows.map((r) => ({
    projectId: r.project_id,
    detection: {
      id: r.id,
      ruleId: sourceIdOf(r),
      severity: r.severity as Severity,
      occurredAt: new Date(r.log_time ?? r.time),
      recordedAt: new Date(r.time),
      tactics: r.mitre_tactics ?? [],
      falsePositive: r.incident_status === 'false_positive',
    },
    ruleTitle: r.rule_title,
    service: r.service,
    source: sourceOf(r),
    groupingKey: r.grouping_key,
    primary: `${r.primary_entity_type}:${r.primary_entity_value}`,
    entities: r.entities,
    incidentId: r.incident_status ? r.incident_id : null,
    incident: r.incident_status
      ? {
          status: r.incident_status,
          source: r.incident_source!,
          createdAt: new Date(r.incident_created_at!),
          resolvedAt: r.incident_resolved_at ? new Date(r.incident_resolved_at) : null,
          dismissedAt: r.incident_dismissed_at ? new Date(r.incident_dismissed_at) : null,
          merged: r.incident_merged !== null,
        }
      : null,
  }));
}

export type ProjectHistoryRow = HistoryRow & { projectId: string | null };

/** Keys an entity owns: its score, and for an address the one rule grouping gives it. */
export function ownKeys(entity: EntityRef): string[] {
  const keys = [riskKey(entity.type, entity.value)];
  if (entity.type === 'ip') keys.push(publicAddressKey(entity.value));
  return keys;
}

/** What the keys of the entities say, by project and key: closings, mutes and the live incident. */
export interface KeyFacts {
  closedAt: Date[];
  dismissedAt: Date[];
  mutes: { ruleIds: string[] | null; from: number; until: number }[];
  live: (IncidentFacts & { id: string }) | null;
}

export const factsId = (projectId: string | null, key: string) => `${projectId ?? 'none'}|${key}`;

/** Every key asked, or every key of the score and of public addresses of the organization. */
export async function loadKeyFacts(
  executor: Kysely<Database>,
  organizationId: string,
  keys?: string[]
): Promise<Map<string, KeyFacts>> {
  let query = executor
    .selectFrom('incident_grouping_keys as k')
    .innerJoin('incidents as i', 'i.id', 'k.incident_id')
    .select([
      'k.project_id', 'k.grouping_key', 'k.released_at', 'k.muted_until', 'k.muted_rule_ids',
      'i.id', 'i.status', 'i.source', 'i.created_at', 'i.resolved_at', 'i.merged_into_incident_id',
    ])
    .select(DISMISSED_AT.as('dismissed_at'))
    .where('k.organization_id', '=', organizationId)
    .where('i.organization_id', '=', organizationId);
  query = keys
    ? query.where('k.grouping_key', '=', sql<string>`ANY(${keys}::text[])`)
    : query.where((eb) => eb.or([eb('k.grouping_key', 'like', 'risk:%'), eb('k.grouping_key', 'like', 'ip:%')]));

  const facts = new Map<string, KeyFacts>();
  for (const row of await query.execute()) {
    const id = factsId(row.project_id, row.grouping_key);
    const known = facts.get(id) ?? { closedAt: [], dismissedAt: [], mutes: [], live: null };
    facts.set(id, known);
    const incident = {
      id: row.id,
      status: row.status,
      source: row.source,
      createdAt: new Date(row.created_at),
      resolvedAt: row.resolved_at ? new Date(row.resolved_at) : null,
      dismissedAt: row.dismissed_at ? new Date(row.dismissed_at) : null,
      merged: row.merged_into_incident_id !== null,
    };
    const closed = closedAt(incident);
    if (closed) known.closedAt.push(closed);
    if (incident.dismissedAt) known.dismissedAt.push(incident.dismissedAt);
    if (!row.released_at && isActive(incident)) known.live = incident;
    if (row.muted_until) {
      const until = new Date(row.muted_until).getTime();
      known.mutes.push({ ruleIds: row.muted_rule_ids, from: until - MUTE_MS, until });
    }
  }
  return facts;
}

export const isActive = (incident: IncidentFacts) =>
  incident.status === 'open' || incident.status === 'investigating';

/**
 * When it was resolved. A false positive is not a reset: what was recorded
 * before it counts nothing (see entityHistory) but keeps its number, so that
 * marking one never makes a later detection worth more.
 */
function closedAt(incident: IncidentFacts): Date | null {
  return incident.status === 'resolved' && !incident.merged ? incident.resolvedAt : null;
}

export interface ManualReset {
  at: Date;
  by: string | null;
  reason: string | null;
}

export async function loadResets(
  executor: Kysely<Database>,
  organizationId: string,
  only?: EntityRef[]
): Promise<Map<string, ManualReset[]>> {
  let query = executor
    .selectFrom('entity_risk_resets')
    .select(['project_id', 'entity_type', 'entity_value', 'reset_at', 'reset_by', 'reason'])
    .where('organization_id', '=', organizationId)
    .orderBy('reset_at', 'desc');
  if (only) query = query.where('entity_value', '=', sql<string>`ANY(${only.map((e) => e.value)}::text[])`);
  const found = new Map<string, ManualReset[]>();
  for (const row of await query.execute()) {
    const id = factsId(row.project_id, `${row.entity_type}:${row.entity_value}`);
    found.set(id, [...(found.get(id) ?? []), { at: new Date(row.reset_at), by: row.reset_by, reason: row.reason }]);
  }
  return found;
}

export interface EntityHistory {
  projectId: string | null;
  entity: EntityRef;
  rows: HistoryRow[];
  detections: ScoredDetection[];
  /** Manual resets, closings, and the moment the score was turned on. */
  resets: Date[];
  manual: ManualReset[];
}

/** Puts the rows of one entity, newest first, together with what resets and mutes it. */
export function entityHistory(
  projectId: string | null,
  entity: EntityRef,
  rows: HistoryRow[],
  keys: Map<string, KeyFacts>,
  manual: Map<string, ManualReset[]>,
  since: Date
): EntityHistory {
  const id = entityId(entity);
  const own = ownKeys(entity).flatMap((key) => keys.get(factsId(projectId, key)) ?? []);
  const mine = manual.get(factsId(projectId, id)) ?? [];
  const resets = [since, ...mine.map((r) => r.at), ...own.flatMap((k) => k.closedAt)];
  // Closing an incident closes it for every entity it holds, not only the one it was opened for.
  let dismissed = Math.max(-Infinity, ...own.flatMap((k) => k.dismissedAt.map((d) => d.getTime())));
  for (const row of rows) {
    if (!row.incident) continue;
    const closed = closedAt(row.incident);
    if (closed) resets.push(closed);
    if (row.incident.dismissedAt) dismissed = Math.max(dismissed, row.incident.dismissedAt.getTime());
  }
  const mutes = own.flatMap((k) => k.mutes);
  // Silenced after a false positive: like the rules of its incident, they count nothing.
  const detections = rows.map(({ detection }) => {
    const at = detection.recordedAt.getTime();
    const muted = mutes.some(
      (m) => at > m.from && at <= m.until && (m.ruleIds === null || m.ruleIds.includes(detection.ruleId))
    );
    return muted || at <= dismissed ? { ...detection, falsePositive: true } : detection;
  });
  return { projectId, entity, rows, detections, resets, manual: mine };
}

/** The time scores are computed at: the database clock, never before the newest detection read. */
export async function databaseNow(executor: Kysely<Database>): Promise<Date> {
  const { rows } = await sql<{ now: Date }>`SELECT clock_timestamp() AS now`.execute(executor);
  return new Date(rows[0].now);
}

export function atLeast(at: Date, rows: HistoryRow[]): Date {
  return rows.length > 0 && rows[0].detection.recordedAt > at ? rows[0].detection.recordedAt : at;
}

