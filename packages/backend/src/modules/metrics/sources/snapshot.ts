/**
 * Who sent which metric in a window, for the Sources, host and service pages.
 *
 * Read from metric_sources (registry.ts), which costs what the sources of the
 * scope are and not what they sent. The points themselves are read only for
 * the newest minutes of the window (not written to the table yet) and for the
 * part older than what the table covers, while the worker still fills it in
 * after an upgrade (backfill.ts). The answers are the ones a read of every
 * point gives.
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
const MAX_CO_VALUES = 20;

export interface SourceScope {
  organizationId: string;
  projectIds: string[];
  from: Date;
  to: Date;
}

/** One project, host, service and metric name with the newest point in the window. */
interface SourceRow {
  projectId: string;
  host: string;
  service: string;
  metric: string;
  last: number;
}

export type SnapshotSource = Omit<MetricSource, 'pointCount'>;

const isHostMetric = (name: string): boolean => HOST_METRIC_PREFIXES.some((p) => name.startsWith(p));
/** Byte order, like the storage engines. */
const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

export class SourceSnapshot {
  constructor(private readonly rows: SourceRow[]) {}

  /** One entry per value of `key`, in byte order. */
  sources(
    key: SourceKey,
    options: { coKey?: SourceKey; excludeHostMetrics?: boolean; only?: string; limit?: number } = {},
  ): SnapshotSource[] {
    const field = key === 'host.name' ? 'host' : 'service';
    const coField = options.coKey === undefined ? null : options.coKey === 'host.name' ? 'host' : 'service';
    const found = new Map<string, { projects: Set<string>; names: Set<string>; co: Set<string>; last: number }>();
    for (const row of this.rows) {
      const value = row[field];
      if (value === '' || (options.only !== undefined && value !== options.only)) continue;
      if (options.excludeHostMetrics && isHostMetric(row.metric)) continue;
      let s = found.get(value);
      if (!s) found.set(value, (s = { projects: new Set(), names: new Set(), co: new Set(), last: -Infinity }));
      s.projects.add(row.projectId);
      s.names.add(row.metric);
      if (coField !== null && row[coField] !== '') s.co.add(row[coField]);
      if (row.last > s.last) s.last = row.last;
    }
    return [...found.entries()]
      .sort(([a], [b]) => byBytes(a, b))
      .slice(0, options.limit)
      .map(([value, s]) => ({
        value,
        projectIds: [...s.projects].sort(),
        lastSeen: new Date(s.last),
        metricCount: s.names.size,
        co: options.coKey === undefined ? {} : { [options.coKey]: [...s.co].sort(byBytes).slice(0, MAX_CO_VALUES) },
      }));
  }

  /** Metric names a source sent, sorted. */
  metricNames(key: SourceKey, value: string): string[] {
    const field = key === 'host.name' ? 'host' : 'service';
    const names = new Set<string>();
    for (const row of this.rows) if (row[field] === value) names.add(row.metric);
    return [...names].sort();
  }
}

/** Where metric_sources is complete from, ms; null when it cannot be used at all. */
async function coveredFrom(): Promise<number | null> {
  const row = await db.selectFrom('metric_sources_state').select(['engine', 'covered_from']).where('id', '=', 1).executeTakeFirst();
  if (!row || row.engine !== STORAGE_ENGINE || row.covered_from === null) return null;
  return new Date(row.covered_from).getTime();
}

interface RunRow {
  project_id: string;
  host_name: string;
  service_name: string;
  metric_name: string;
  first_seen_at: Date;
  last_seen_at: Date;
}

/**
 * Rows of the table that touch the window. For one host also the rows that say
 * whether its services are real ones (they send more than host metrics, from
 * any host): `services` are the ones already seen on it in the points.
 */
async function readRuns(scope: SourceScope, only: { key: SourceKey; value: string } | undefined, services: string[]): Promise<RunRow[]> {
  const projects = sql`m.project_id = ANY(${scope.projectIds}::uuid[])`;
  const window = sql`m.last_seen_at >= ${scope.from} AND m.first_seen_at <= ${scope.to}`;
  const columns = sql`m.project_id, m.host_name, m.service_name, m.metric_name, m.first_seen_at, m.last_seen_at`;
  const source = sql`metric_sources m JOIN projects p ON p.id = m.project_id AND p.organization_id = ${scope.organizationId}`;
  if (only === undefined) {
    return (await sql<RunRow>`SELECT ${columns} FROM ${source} WHERE ${projects} AND ${window}`.execute(db)).rows;
  }
  if (only.key === 'service.name') {
    return (await sql<RunRow>`SELECT ${columns} FROM ${source} WHERE ${projects} AND ${window} AND m.service_name = ${only.value}`.execute(db)).rows;
  }
  const own = (await sql<RunRow>`SELECT ${columns} FROM ${source} WHERE ${projects} AND ${window} AND m.host_name = ${only.value}`.execute(db)).rows;
  const wanted = new Set([...services, ...own.map((r) => r.service_name)]);
  for (const r of own) if (!isHostMetric(r.metric_name)) wanted.delete(r.service_name);
  wanted.delete('');
  if (wanted.size === 0) return own;
  const hostMetrics = HOST_METRIC_PREFIXES.map((p) => `${p}%`);
  const others = await sql<RunRow>`
    SELECT ${columns} FROM ${source}
    WHERE ${projects} AND ${window} AND m.service_name = ANY(${[...wanted]}::text[])
      AND NOT (m.metric_name LIKE ANY(${hostMetrics}::text[]))
  `.execute(db);
  return [...own, ...others.rows];
}

/**
 * The sources of a scope. With `only`, the answers about that host or service
 * (and whether the services of that host are real) are complete, the others
 * are not.
 */
export async function loadSourceSnapshot(scope: SourceScope, only?: { key: SourceKey; value: string }): Promise<SourceSnapshot> {
  if (scope.projectIds.length === 0) return new SourceSnapshot([]);
  const from = scope.from.getTime();
  const to = scope.to.getTime();
  const rows = new Map<string, SourceRow>();
  const keyOf = (r: Omit<SourceRow, 'last'>): string => `${r.projectId}\0${r.host}\0${r.service}\0${r.metric}`;
  const add = (row: SourceRow): void => {
    const key = keyOf(row);
    const known = rows.get(key);
    if (!known) rows.set(key, row);
    else if (row.last > known.last) known.last = row.last;
  };
  const readPoints = async (start: number, end: number): Promise<void> => {
    const { series } = await reservoir.getMetricSourceSeries({
      organizationId: scope.organizationId,
      projectId: scope.projectIds,
      from: new Date(start),
      to: new Date(end),
      keys: ['host.name', 'service.name'],
    });
    for (const s of series) {
      add({ projectId: s.projectId, host: s.values['host.name'], service: s.values['service.name'], metric: s.metricName, last: s.lastSeen.getTime() });
    }
  };

  const covered = await coveredFrom();
  const tailFrom = Math.max(from, Math.min(to, Date.now()) - TAIL_MS);
  if (covered === null || covered >= tailFrom || from >= tailFrom) {
    await readPoints(from, to);
    return new SourceSnapshot([...rows.values()]);
  }
  await Promise.all([readPoints(tailFrom, to), ...(covered > from ? [readPoints(from, covered)] : [])]);

  const services = only?.key === 'host.name' ? [...rows.values()].filter((r) => r.host === only.value).map((r) => r.service) : [];
  // The end of a row is a point: in the window, it is the newest one of that
  // source. A row that goes on past the window has a point every RUN_GAP_MS at
  // least, so its newest one before `to` is in that last stretch. The tail
  // just read has it for whoever sends often; for the others (a window that
  // ends in the past, a metric sent every half an hour) the stretch is read.
  let unsure = false;
  for (const r of await readRuns(scope, only, services)) {
    const row = { projectId: r.project_id, host: r.host_name, service: r.service_name, metric: r.metric_name };
    const last = new Date(r.last_seen_at).getTime();
    if (last <= to) {
      add({ ...row, last });
      continue;
    }
    if (!rows.has(keyOf(row))) unsure = true;
  }
  if (unsure) await readPoints(Math.max(from, to - RUN_GAP_MS), to);
  return new SourceSnapshot([...rows.values()]);
}
