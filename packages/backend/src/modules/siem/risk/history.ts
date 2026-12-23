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
import { sourceId, sourceIdOf, sourceOf, type DetectionSource } from '../detection-source.js';
import { publicAddressKey, riskKey } from '../grouping/key.js';
import { fileIntegrityOnly } from '../grouping/store.js';
import { MUTE_MS } from '../grouping/thresholds.js';
import { FILE_CHANGE_RULE, HISTORY_HOURS } from './score.js';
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
  /** A file change Wazuh reported below high: all of them count as one rule. */
  fileChange: boolean;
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
export const DISMISSED_AT = sql<Date | null>`CASE WHEN i.status = 'false_positive' THEN coalesce(
  (SELECT max(h.created_at) FROM incident_history h
   WHERE h.incident_id = i.id AND h.action = 'status_change' AND h.new_value = 'false_positive'),
  i.updated_at) END`;

/** The score opened it, or one that was merged into it. */
const BY_SCORE = sql<boolean>`EXISTS (
  SELECT 1 FROM incidents a JOIN incident_history h ON h.incident_id = a.id
  WHERE a.organization_id = i.organization_id AND (a.id = i.id OR a.merged_into_incident_id = i.id)
    AND h.action = 'created' AND h.metadata ->> 'reason' = 'risk_score')`;

/** One rule for the score, whatever Wazuh calls them: a package update changes hundreds of files. */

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
    .select([DISMISSED_AT.as('incident_dismissed_at'), fileIntegrityOnly('d').as('file_change')])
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
      ruleId: r.file_change ? FILE_CHANGE_RULE : sourceIdOf(r),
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
    fileChange: r.file_change,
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

/** What the keys of the entities say, by project and key: their incidents, mutes and the live one. */
export interface KeyFacts {
  /** Every incident that holds or held the key. */
  incidents: KeyIncident[];
  mutes: { ruleIds: string[] | null; from: number; until: number }[];
  live: KeyIncident | null;
}

export type KeyIncident = IncidentFacts & { id: string; byScore: boolean };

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
    .select([DISMISSED_AT.as('dismissed_at'), BY_SCORE.as('by_score')])
    .where('k.organization_id', '=', organizationId)
    .where('i.organization_id', '=', organizationId);
  query = keys
    ? query.where('k.grouping_key', '=', sql<string>`ANY(${keys}::text[])`)
    : query.where((eb) => eb.or([eb('k.grouping_key', 'like', 'risk:%'), eb('k.grouping_key', 'like', 'ip:%')]));

  const facts = new Map<string, KeyFacts>();
  for (const row of await query.execute()) {
    const id = factsId(row.project_id, row.grouping_key);
    const known = facts.get(id) ?? { incidents: [], mutes: [], live: null };
    facts.set(id, known);
    const incident = {
      id: row.id,
      status: row.status,
      source: row.source,
      createdAt: new Date(row.created_at),
      resolvedAt: row.resolved_at ? new Date(row.resolved_at) : null,
      dismissedAt: row.dismissed_at ? new Date(row.dismissed_at) : null,
      merged: row.merged_into_incident_id !== null,
      byScore: row.by_score,
    };
    known.incidents.push(incident);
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
  /** What the score shows. */
  detections: ScoredDetection[];
  /** What counts towards opening: not what sits in an open incident about somebody else. */
  opening: ScoredDetection[];
  /** Incidents of the entity itself: only these it joins, and only closing these resets it. */
  own: Set<string>;
  /** Manual resets, closings, and the moment the score was turned on. */
  resets: Date[];
  manual: ManualReset[];
}

export interface OwnIncident {
  id: string;
  facts: IncidentFacts;
}

/** What the incidents, keys and manual resets of an entity say about its detections. */
export interface Standing {
  own: Set<string>;
  resets: Date[];
  manual: ManualReset[];
  /** What was recorded up to here counts nothing: an incident of its own was a false positive. */
  dismissed: number;
  mutes: KeyFacts['mutes'];
}

/**
 * An incident is the entity's own when the score opened it for the entity, when
 * it holds the key of its address, or when one of its detections is mainly
 * about the entity (`primary`). Any other only names it.
 */
export function standingOf(
  projectId: string | null,
  entity: EntityRef,
  primary: OwnIncident[],
  keys: Map<string, KeyFacts>,
  manual: Map<string, ManualReset[]>,
  since: Date
): Standing {
  const [risk, address] = ownKeys(entity).map((key) => keys.get(factsId(projectId, key)));
  const mine = manual.get(factsId(projectId, entityId(entity))) ?? [];
  const owned: OwnIncident[] = [
    ...(risk?.incidents.filter((i) => i.byScore) ?? []).map((i) => ({ id: i.id, facts: i })),
    ...(address?.incidents ?? []).map((i) => ({ id: i.id, facts: i })),
    ...primary,
  ];
  const resets = [since, ...mine.map((r) => r.at)];
  let dismissed = -Infinity;
  for (const { facts } of owned) {
    const closed = closedAt(facts);
    if (closed) resets.push(closed);
    if (facts.dismissedAt) dismissed = Math.max(dismissed, facts.dismissedAt.getTime());
  }
  return {
    own: new Set(owned.map((o) => o.id)),
    resets,
    manual: mine,
    dismissed,
    mutes: [...(risk?.mutes ?? []), ...(address?.mutes ?? [])],
  };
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
  const primary = rows.flatMap((r) => (r.primary === id && r.incidentId ? [{ id: r.incidentId, facts: r.incident! }] : []));
  const standing = standingOf(projectId, entity, primary, keys, manual, since);
  const { own, dismissed, mutes } = standing;
  const counts = rows.map((row) => {
    const { detection, incident, incidentId } = row;
    const at = detection.recordedAt.getTime();
    const muted = mutes.some(
      (m) => at > m.from && at <= m.until && (m.ruleIds === null || m.ruleIds.includes(sourceId(row.source)))
    );
    const somebodyElses = incident !== null && !own.has(incidentId!);
    // Closing somebody else's incident takes away what is inside it and nothing more.
    const gone = muted || at <= dismissed || (somebodyElses && !isActive(incident));
    return {
      shown: gone ? { ...detection, falsePositive: true } : detection,
      opening: gone || somebodyElses ? { ...detection, falsePositive: true } : detection,
    };
  });
  return {
    projectId,
    entity,
    rows,
    detections: counts.map((c) => c.shown),
    opening: counts.map((c) => c.opening),
    own,
    resets: standing.resets,
    manual: standing.manual,
  };
}

/**
 * Changes whenever anybody resolves, reopens or marks an incident of the
 * organization: what a kept or earlier computation is checked against.
 */
export async function statusVersion(executor: Kysely<Database>, organizationId: string): Promise<string> {
  const { rows } = await sql<{ n: number; last: string | null }>`
    SELECT count(*)::int AS n, max(h.created_at)::text AS last
    FROM incidents i JOIN incident_history h ON h.incident_id = i.id AND h.action = 'status_change'
    WHERE i.organization_id = ${organizationId}
  `.execute(executor);
  return `${rows[0].n}:${rows[0].last}`;
}

/** The time scores are computed at: the database clock, never before the newest detection read. */
export async function databaseNow(executor: Kysely<Database>): Promise<Date> {
  const { rows } = await sql<{ now: Date }>`SELECT clock_timestamp() AS now`.execute(executor);
  return new Date(rows[0].now);
}

export function atLeast(at: Date, rows: HistoryRow[]): Date {
  return rows.length > 0 && rows[0].detection.recordedAt > at ? rows[0].detection.recordedAt : at;
}

