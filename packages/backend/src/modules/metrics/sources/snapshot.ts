/**
 * Who sent which metric in a window, for the Sources, host and service pages.
 *
 * Read from metric_sources (registry.ts), grouped in Postgres, which costs
 * what the sources of the window are and not what they sent, plus the newest
 * minutes of the window from the points (not written yet). When the table
 * cannot vouch for the window (history not filled in yet after an upgrade, a
 * hole, a window of a few minutes) the pages run the reads of 1.8, grouped by
 * the engine. The answers are the ones a read of every point gives.
 */
import { sql } from 'kysely';
import { HOST_METRIC_PREFIXES } from '@logtide/shared';
import type { MetricSource } from '@logtide/reservoir';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { STORAGE_ENGINE } from '../../../database/storage-config.js';
import { RUN_GAP_MS } from './registry.js';

export type SourceKey = 'host.name' | 'service.name';

/** The end of the window always read from the points: longer than the registry takes to write. */
export const TAIL_MS = 7 * 60_000;
/** Hosts, and services, a snapshot lists at most (byte order). */
export const SNAPSHOT_LIMIT = 5000;
const MAX_CO_VALUES = 20;
/** Metric names one source can send; far above anything real. */
const MAX_NAMES = 10_000;

export interface SourceScope {
  organizationId: string;
  projectIds: string[];
  from: Date;
  to: Date;
}

export type SnapshotSource = Omit<MetricSource, 'pointCount'>;

interface Grouped {
  value: string;
  projects: string[];
  last: number;
  names: number;
  co: string[] | null;
}

export class SourceSnapshot {
  constructor(
    private readonly hosts: SnapshotSource[],
    /** Services of more than host level metrics: an agent is not a service. */
    private readonly services: SnapshotSource[],
    private readonly names: string[] = [],
  ) {}

  /** One entry per value of `key`, in byte order. Services always leave host metrics out. */
  sources(key: SourceKey, options: { coKey?: SourceKey; excludeHostMetrics?: true; only?: string; limit?: number } = {}): SnapshotSource[] {
    return (key === 'host.name' ? this.hosts : this.services)
      .filter((s) => options.only === undefined || s.value === options.only)
      .slice(0, options.limit)
      .map((s) => (options.coKey === undefined ? { ...s, co: {} } : s));
  }

  /** Metric names the source of the snapshot (`only`) sent, sorted. */
  metricNames(_key: SourceKey, _value: string): string[] {
    return this.names;
  }
}

/** Whether the table vouches for [from, to]: the history is filled in that far and no hole touches it. */
async function vouches(from: number, to: number): Promise<boolean> {
  const { rows } = await sql<{ ok: boolean }>`
    SELECT s.engine = ${STORAGE_ENGINE} AND s.covered_from <= ${new Date(from)} AND NOT EXISTS (
      SELECT 1 FROM metric_source_holes h WHERE h.hole_from <= ${new Date(to)} AND h.hole_to >= ${new Date(from)}
    ) AS ok
    FROM metric_sources_state s WHERE s.id = 1
  `.execute(db);
  return rows[0]?.ok === true;
}

/** The reads of 1.8 (service.ts at 2acaf5a2), grouped by the engine. */
async function asBefore(scope: SourceScope, only: { key: SourceKey; value: string } | undefined, co: boolean): Promise<SourceSnapshot> {
  const base = { organizationId: scope.organizationId, projectId: scope.projectIds, from: scope.from, to: scope.to, limit: SNAPSHOT_LIMIT };
  const strip = (sources: MetricSource[]): SnapshotSource[] => sources.map(({ pointCount: _points, ...s }) => s);
  const [hosts, services, names] = await Promise.all([
    only?.key === 'service.name'
      ? Promise.resolve([])
      : reservoir.getMetricSources({ ...base, key: 'host.name', ...(co ? { coKeys: ['service.name'] } : {}) }).then((r) => strip(r.sources)),
    reservoir
      .getMetricSources({ ...base, key: 'service.name', excludeMetricPrefixes: [...HOST_METRIC_PREFIXES], ...(co ? { coKeys: ['host.name'] } : {}) })
      .then((r) => strip(r.sources)),
    only === undefined
      ? Promise.resolve([])
      : reservoir
          .getMetricNames({ ...base, limit: MAX_NAMES, filters: [{ scope: 'resource', key: only.key, op: 'eq', values: [only.value] }] })
          .then((r) => r.names.map((n) => n.name)),
  ]);
  return new SourceSnapshot(hosts, services, [...new Set(names)].sort());
}

/** Newest point per project, host, service and metric name, from the points. */
class PointRows {
  private readonly rows = new Map<string, { projectId: string; host: string; service: string; metric: string; last: number }>();

  async read(scope: SourceScope, start: number, end: number): Promise<void> {
    if (start > end) return;
    const { series } = await reservoir.getMetricSourceSeries({
      organizationId: scope.organizationId,
      projectId: scope.projectIds,
      from: new Date(start),
      to: new Date(end),
      keys: ['host.name', 'service.name'],
    });
    for (const s of series) {
      const row = { projectId: s.projectId, host: s.values['host.name'], service: s.values['service.name'], metric: s.metricName, last: s.lastSeen.getTime() };
      const key = `${row.projectId}\0${row.host}\0${row.service}\0${row.metric}`;
      const known = this.rows.get(key);
      if (!known || row.last > known.last) this.rows.set(key, row);
    }
  }

  /** As a table for SQL. */
  get table() {
    const rows = [...this.rows.values()];
    return sql`(SELECT * FROM unnest(
      ${rows.map((r) => r.projectId)}::uuid[],
      ${rows.map((r) => r.host)}::text[],
      ${rows.map((r) => r.service)}::text[],
      ${rows.map((r) => r.metric)}::text[],
      ${rows.map((r) => new Date(r.last).toISOString())}::timestamptz[]
    ) AS r(project_id, host_name, service_name, metric_name, last_seen_at))`;
  }
}

/**
 * Groups the table and the points read into hosts, services and the names of
 * `only`, in one statement. `unsure`: a row goes on past the window and the
 * points read do not have its newest point before `to`.
 */
async function group(
  scope: SourceScope,
  points: PointRows,
  tailFrom: number,
  only: { key: SourceKey; value: string } | undefined,
): Promise<{ unsure: boolean; hosts: Grouped[]; services: Grouped[]; names: string[] | null }> {
  const window = sql`m.project_id = ANY(${scope.projectIds}::uuid[]) AND m.last_seen_at >= ${scope.from} AND m.first_seen_at <= ${scope.to}`;
  // For one host also the rows that say whether its services are real ones (from any host).
  const onlyRuns =
    only === undefined
      ? sql``
      : only.key === 'service.name'
        ? sql`AND m.service_name = ${only.value}`
        : sql`AND (m.host_name = ${only.value} OR m.service_name IN (
            SELECT m2.service_name FROM metric_sources m2
            WHERE m2.project_id = ANY(${scope.projectIds}::uuid[]) AND m2.host_name = ${only.value}
              AND m2.last_seen_at >= ${scope.from} AND m2.first_seen_at <= ${scope.to}
            UNION SELECT service_name FROM raw WHERE host_name = ${only.value}))`;
  const hostFilter = only === undefined ? sql`` : only.key === 'host.name' ? sql`AND host_name = ${only.value}` : sql`AND false`;
  const serviceFilter =
    only === undefined
      ? sql``
      : only.key === 'service.name'
        ? sql`AND service_name = ${only.value}`
        : sql`AND service_name IN (SELECT service_name FROM u WHERE host_name = ${only.value})`;
  const names =
    only === undefined
      ? sql`NULL::json`
      : sql`(SELECT json_agg(DISTINCT metric_name) FROM u WHERE ${sql.ref(only.key === 'host.name' ? 'host_name' : 'service_name')} = ${only.value})`;
  const grouped = (key: 'host_name' | 'service_name', co: 'host_name' | 'service_name', filter: ReturnType<typeof sql>, extra: ReturnType<typeof sql>) => sql`
    (SELECT coalesce(json_agg(g ORDER BY g.value COLLATE "C"), '[]') FROM (
      SELECT ${sql.ref(key)} AS value,
             array_agg(DISTINCT project_id::text ORDER BY project_id::text) AS projects,
             round(extract(epoch FROM max(last_seen_at)) * 1000)::bigint AS last,
             count(DISTINCT metric_name) AS names,
             (array_agg(DISTINCT ${sql.ref(co)} COLLATE "C" ORDER BY ${sql.ref(co)} COLLATE "C") FILTER (WHERE ${sql.ref(co)} <> ''))[1:${sql.lit(MAX_CO_VALUES)}] AS co
      FROM u WHERE ${sql.ref(key)} <> '' ${extra} ${filter}
      GROUP BY 1 ORDER BY ${sql.ref(key)} COLLATE "C" LIMIT ${SNAPSHOT_LIMIT}
    ) g)`;
  const notHostMetric = sql`AND NOT EXISTS (SELECT 1 FROM unnest(${[...HOST_METRIC_PREFIXES]}::text[]) x WHERE starts_with(metric_name, x))`;
  const result = await sql<{ r: { unsure: boolean; hosts: Grouped[]; services: Grouped[]; names: string[] | null } }>`
    WITH raw AS ${points.table},
    runs AS (
      SELECT m.project_id, m.host_name, m.service_name, m.metric_name, m.last_seen_at
      FROM metric_sources m JOIN projects p ON p.id = m.project_id AND p.organization_id = ${scope.organizationId}
      WHERE ${window} ${onlyRuns}
    ),
    u AS (
      SELECT * FROM runs WHERE last_seen_at <= ${scope.to}
      UNION ALL SELECT * FROM raw
    )
    SELECT json_build_object(
      'unsure', EXISTS (
        SELECT 1 FROM runs m WHERE m.last_seen_at > ${scope.to} AND NOT EXISTS (
          SELECT 1 FROM raw r
          WHERE r.last_seen_at >= ${new Date(tailFrom)} AND r.project_id = m.project_id AND r.host_name = m.host_name
            AND r.service_name = m.service_name AND r.metric_name = m.metric_name)),
      'hosts', ${grouped('host_name', 'service_name', hostFilter, sql``)},
      'services', ${grouped('service_name', 'host_name', serviceFilter, notHostMetric)},
      'names', ${names}
    ) AS r
  `.execute(db);
  return result.rows[0].r;
}

const toSources = (rows: Grouped[], coKey: SourceKey): SnapshotSource[] =>
  rows.map((g) => ({
    value: g.value,
    projectIds: g.projects,
    lastSeen: new Date(Number(g.last)),
    metricCount: Number(g.names),
    co: { [coKey]: g.co ?? [] },
  }));

/**
 * The sources of a scope. With `only`, the answers about that host or service
 * (and whether the services of that host are real) are complete, the others
 * are not. Without `co` the co-values may be left out (the index).
 */
export async function loadSourceSnapshot(
  scope: SourceScope,
  only?: { key: SourceKey; value: string },
  options: { co?: boolean } = {},
): Promise<SourceSnapshot> {
  if (scope.projectIds.length === 0) return new SourceSnapshot([], []);
  const from = scope.from.getTime();
  const to = scope.to.getTime();
  const tailFrom = Math.max(from, Math.min(to, Date.now()) - TAIL_MS);
  // The newest minutes are always read from the points, so only what is before them must be vouched for.
  if (from >= tailFrom || !(await vouches(from, tailFrom))) return asBefore(scope, only, options.co !== false);

  const points = new PointRows();
  await points.read(scope, tailFrom, to);
  let result = await group(scope, points, tailFrom, only);
  if (result.unsure) {
    // The end of a row is a point: in the window, it is the newest one of that
    // source. A row that goes on past the window has a point every RUN_GAP_MS
    // at least, so its newest one before `to` is in that last stretch. The
    // tail has it for whoever sends often; for the others (a window that ends
    // in the past, a metric sent every half an hour) the stretch is read.
    const stretch = Math.max(from, to - RUN_GAP_MS);
    await points.read(scope, stretch, to);
    result = await group(scope, points, stretch, only);
  }
  return new SourceSnapshot(
    toSources(result.hosts, 'service.name'),
    toSources(result.services, 'host.name'),
    [...new Set(result.names ?? [])].sort(),
  );
}
