import { sql, type RawBuilder, type SqlBool } from 'kysely';
import type {
  DetectionEntityRef,
  DetectionEntityType,
  DetectionEvent,
  DetectionGroup,
  DetectionSourceFilter,
  IncidentDetectionSummary,
  PackCategory,
  Severity,
} from '@logtide/shared';
import { db } from '../../database/connection.js';
import { ruleAuthors, withRuleAuthors } from '../sigma/rule-authors.js';
import { techniqueFilter } from './attack/read.js';
import { mapDetectionEvent } from './detection-mapper.js';
import { fromSources, SOURCE_COLUMNS, sourceIdOf, sourceOf, type SourceColumns } from './detection-source.js';
import { findSources } from './detection-source-lookup.js';

export interface DetectionFilters {
  organizationId: string;
  /** Undefined = every project, an empty list = none. */
  projectIds?: string[];
  ruleIds?: string[];
  sources?: DetectionSourceFilter[];
  severity?: Severity[];
  category?: PackCategory[];
  service?: string;
  /** One ATT&CK technique, with its sub-techniques. */
  technique?: string;
  /** Any entity of the detection, not only the one it is grouped by. */
  entity?: DetectionEntityRef;
  incidentId?: string;
  withoutIncident?: boolean;
  /** Those made by rules and detectors in test, and only those. Left out, they are never included. */
  test?: boolean;
  from?: Date;
  to?: Date;
  /** Only the detections of the grouped row this detection belongs to. */
  like?: LikeRow;
  /** Incidents the reader may not connect with their detections: shown and filtered as if in none. */
  hidden?: string[];
}

/** The columns a row of the grouped list is made of, besides the period. */
export interface LikeRow extends SourceColumns {
  project_id: string | null;
  service: string;
  severity: Severity;
  primary_entity_type: DetectionEntityType | null;
  primary_entity_value: string | null;
  incident_id: string | null;
}

const TOP = 50;

/** The incident as the reader may know it. A literal: the same text must stand in SELECT and GROUP BY. */
const incidentFor = (hidden: string[] | undefined): RawBuilder<string | null> =>
  hidden?.length
    ? sql`(CASE WHEN incident_id = ANY(${sql.lit(`{${hidden.join(',')}}`)}::uuid[]) THEN NULL ELSE incident_id END)`
    : sql`incident_id`;

/** Detections made in test have a table of their own; read with the columns of the real ones. */
const TEST_DETECTIONS = sql`(SELECT t.*, NULL::uuid AS incident_id, NULL::text AS grouping_state FROM test_detections t)`.as(
  'detection_events'
) as unknown as 'detection_events';

/**
 * A deleted receiver leaves its rules without one. Those count as Wazuh, the only
 * receiver that makes detections.
 */
function fromSourceKind(source: DetectionSourceFilter, organizationId: string): RawBuilder<SqlBool> {
  if (source === 'sigma') return sql<SqlBool>`(detector_id IS NULL AND external_rule_id IS NULL)`;
  if (source === 'detector') return sql<SqlBool>`detector_id IS NOT NULL`;
  const others = sql`SELECT x.id FROM external_rules x JOIN receivers r ON r.id = x.receiver_id
    WHERE x.organization_id = ${organizationId} AND r.adapter_type <> 'wazuh'`;
  return source === 'external'
    ? sql<SqlBool>`external_rule_id IN (${others})`
    : sql<SqlBool>`(external_rule_id IS NOT NULL AND external_rule_id NOT IN (${others}))`;
}

function filtered(filters: DetectionFilters) {
  let query = db.selectFrom(filters.test ? TEST_DETECTIONS : 'detection_events').where('organization_id', '=', filters.organizationId);
  if (filters.projectIds) query = query.where('project_id', '=', sql<string>`ANY(${filters.projectIds}::uuid[])`);
  if (filters.ruleIds?.length) query = query.where(fromSources(filters.ruleIds));
  if (filters.sources?.length) {
    const { organizationId, sources } = filters;
    query = query.where((eb) => eb.or(sources.map((source) => fromSourceKind(source, organizationId))));
  }
  if (filters.severity?.length) query = query.where('severity', 'in', filters.severity);
  if (filters.category?.length) query = query.where('category', 'in', filters.category);
  if (filters.service) query = query.where('service', '=', filters.service);
  if (filters.technique) {
    query = query.where(sql<SqlBool>`mitre_techniques && ${techniqueFilter(filters.technique)}::text[]`);
  }
  if (filters.entity) {
    const { type, value } = filters.entity;
    query = query.where((eb) =>
      eb.or([
        eb.and([eb('primary_entity_type', '=', type), eb('primary_entity_value', '=', value)]),
        sql<SqlBool>`entities @> ${JSON.stringify([{ type, value }])}::jsonb`,
      ])
    );
  }
  if (filters.incidentId) query = query.where('incident_id', '=', filters.incidentId);
  if (filters.withoutIncident) query = query.where(sql<SqlBool>`${incidentFor(filters.hidden)} IS NULL`);
  if (filters.from) query = query.where('time', '>=', filters.from);
  if (filters.to) query = query.where('time', '<=', filters.to);
  const like = filters.like;
  if (like) {
    query = query
      .where(fromSources([sourceIdOf(like)]))
      .where('service', '=', like.service)
      .where('severity', '=', like.severity)
      .where('project_id', like.project_id === null ? 'is' : '=', like.project_id)
      .where(
        like.incident_id === null
          ? sql<SqlBool>`${incidentFor(filters.hidden)} IS NULL`
          : sql<SqlBool>`incident_id = ${like.incident_id}`
      )
      .where('primary_entity_type', like.primary_entity_type === null ? 'is' : '=', like.primary_entity_type)
      .where('primary_entity_value', like.primary_entity_value === null ? 'is' : '=', like.primary_entity_value);
  }
  return query;
}

/** The row of the grouped list a detection belongs to, within the organization and the period. */
export async function rowOf(filters: DetectionFilters, detectionId: string): Promise<LikeRow | null> {
  const { organizationId, from, to, test, hidden } = filters;
  const row = await filtered({ organizationId, from, to, test })
    .select([
      ...SOURCE_COLUMNS, 'project_id', 'service', 'severity', 'primary_entity_type', 'primary_entity_value',
    ])
    .select(incidentFor(hidden).as('incident_id'))
    .where('id', '=', detectionId)
    .executeTakeFirst();
  return row ?? null;
}

export async function listDetections(
  filters: DetectionFilters,
  page: { limit: number; offset: number }
): Promise<{ detections: DetectionEvent[]; total: number }> {
  const [rows, count] = await Promise.all([
    filtered(filters)
      .selectAll()
      .orderBy('time', 'desc')
      .orderBy('id')
      .limit(page.limit)
      .offset(page.offset)
      .execute(),
    filtered(filters).select(sql<number>`count(*)::int`.as('n')).executeTakeFirstOrThrow(),
  ]);
  const hidden = new Set(filters.hidden);
  const detections = rows.map((row) => ({
    ...mapDetectionEvent(row),
    ...(row.incident_id && hidden.has(row.incident_id) && { incidentId: null }),
    ...(filters.test ? { isTest: true } : {}),
  }));
  return { detections: await withRuleAuthors(filters.organizationId, detections), total: count.n };
}

/** Same rule, service, severity, project, entity and incident in one row with its count, newest first. */
export async function groupedDetections(
  filters: DetectionFilters,
  page: { limit: number; offset: number }
): Promise<{ groups: DetectionGroup[]; total: number }> {
  const by = [
    ...SOURCE_COLUMNS, 'project_id', 'service', 'severity', 'primary_entity_type', 'primary_entity_value',
  ] as const;
  const incident = incidentFor(filters.hidden);
  const rows = await filtered(filters)
    .select(by)
    .select([
      incident.as('incident_id'),
      sql<string>`(array_agg(rule_title ORDER BY time DESC))[1]`.as('rule_title'),
      sql<PackCategory>`max(category)`.as('category'),
      sql<string>`(array_agg(id ORDER BY time DESC))[1]`.as('latest_id'),
      sql<number>`count(*)::int`.as('count'),
      sql<Date>`min(time)`.as('first'),
      sql<Date>`max(time)`.as('last'),
      sql<number>`count(*) OVER ()::int`.as('total'),
    ])
    .groupBy(by)
    .groupBy(incident)
    .orderBy(sql`max(time)`, 'desc')
    .orderBy(sql`(array_agg(id ORDER BY time DESC))[1]`)
    .limit(page.limit)
    .offset(page.offset)
    .execute();

  let total = rows[0]?.total ?? 0;
  if (rows.length === 0 && page.offset > 0) {
    total = (await groupedDetections(filters, { limit: 1, offset: 0 })).total;
  }
  return {
    total,
    groups: rows.map((r) => ({
      ruleId: sourceIdOf(r),
      sourceKind: sourceOf(r).kind,
      sigmaRuleId: r.sigma_rule_id,
      ruleTitle: r.rule_title,
      projectId: r.project_id,
      service: r.service,
      severity: r.severity,
      category: r.category ?? 'security',
      entity: entityRef(r.primary_entity_type, r.primary_entity_value),
      incidentId: r.incident_id,
      count: r.count,
      from: new Date(r.first).toISOString(),
      to: new Date(r.last).toISOString(),
      latestDetectionId: r.latest_id,
    })),
  };
}

function entityRef(type: DetectionEntityType | null, value: string | null): DetectionEntityRef | null {
  return type && value !== null ? { type, value } : null;
}

/** Counted over every detection of the incident, however many the page shows. */
export async function summarizeIncident(
  organizationId: string,
  incidentId: string,
  only: { ruleId?: string } = {}
): Promise<IncidentDetectionSummary> {
  const all = () => filtered({ organizationId, incidentId, ruleIds: only.ruleId ? [only.ruleId] : undefined });
  const [rules, services, entities, total] = await Promise.all([
    // By id: two rules can have the same name. The title comes from the
    // detections, so a deleted rule keeps it.
    all()
      .select([
        ...SOURCE_COLUMNS,
        sql<string>`(array_agg(rule_title ORDER BY time DESC))[1]`.as('title'),
        sql<Severity>`(array_agg(severity ORDER BY time DESC))[1]`.as('severity'),
        sql<number>`count(*)::int`.as('count'),
        sql<Date>`max(time)`.as('last'),
      ])
      .groupBy([...SOURCE_COLUMNS])
      .orderBy(sql`count(*)`, 'desc')
      .limit(TOP)
      .execute(),
    all()
      .select(['service', sql<number>`count(*)::int`.as('count')])
      .groupBy('service')
      .orderBy(sql`count(*)`, 'desc')
      .limit(TOP)
      .execute(),
    all()
      .where('entities', 'is not', null)
      .innerJoin(
        sql<{ type: DetectionEntityType; value: string }>`LATERAL jsonb_to_recordset(entities)`.as<'e'>(
          sql`e(type text, value text)`
        ),
        (join) => join.on(sql`true`)
      )
      .select(['e.type', 'e.value', sql<number>`count(*)::int`.as('count')])
      .groupBy(['e.type', 'e.value'])
      .orderBy(sql`count(*)`, 'desc')
      .limit(TOP)
      .execute(),
    all().select(sql<number>`count(*)::int`.as('n')).executeTakeFirstOrThrow(),
  ]);

  const ids = rules.map(sourceIdOf);
  const [existing, authors] = await Promise.all([findSources(organizationId, ids), ruleAuthors(organizationId, ids)]);
  return {
    total: total.n,
    rules: rules.map((r) => ({
      ruleId: sourceIdOf(r),
      sourceKind: sourceOf(r).kind,
      title: r.title,
      severity: r.severity,
      count: r.count,
      lastTime: new Date(r.last).toISOString(),
      deleted: !existing.has(sourceIdOf(r)),
      ...(authors.has(sourceIdOf(r)) && { author: authors.get(sourceIdOf(r)) }),
    })),
    services: services.map((s) => ({ name: s.service, count: s.count })),
    entities: entities.map((e) => ({ type: e.type, value: e.value, count: e.count })),
  };
}
