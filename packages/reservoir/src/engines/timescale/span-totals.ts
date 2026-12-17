// ============================================================================
// Hourly span totals on TimescaleDB (1.9.0)
// ============================================================================
// Three plain tables kept by the engine (backend migration 094):
//   span_totals          one row per project, hour, service, operation, kind,
//                        status, root and latency bucket, with the stored spans
//                        per duration quantum in two arrays (qs, ns); and the
//                        same for all operations together (operation_name null),
//                        for the reads that do not ask for one
//   span_totals_hours    the hours that are built, for every project at once
//   span_totals_changes  (project, hour) pairs whose spans changed
//
// An hour may be read from the totals when it is built and has no change. One
// rule keeps that true: whoever adds spans to an hour that may be built, or
// deletes spans, writes the change in the same statement as the spans. A build
// reads the spans and removes the changes it sees in one statement, so with
// one snapshot: spans it could not see leave their change behind, and the hour
// keeps being read from the spans until it is built again.
//
// Writers that know nothing of this (an older version still running or run
// again for a while, SQL by hand) break the rule, so every refresh also counts
// the spans of a few built hours again, all of them about once a day.
//
// Not a continuous aggregate: its invalidations are ranges of time without a
// project, so the purge of one project would compute the hours of all of them
// again, and neither its rows nor its idea of "complete" can be corrected for
// one project.

import { LATENCY_HISTOGRAM_BOUNDS_MS } from '../../core/constants.js';
import { SPAN_TOTALS_MIN_RANGE_MS } from '../../core/duration-quantum.js';

const HOUR_MS = 3_600_000;

/** Runs of built hours one read takes from the totals; with more, the shortest are read from the spans. */
export const SPAN_TOTALS_MAX_RUNS = 24;
/**
 * Spans older than this are written with a change. It must stay shorter than
 * HOUR_SETTLE_MINUTES: an hour is built only when no statement that could add
 * spans to it without a change is still running.
 */
const LATE_AFTER_MINUTES = 5;
/** An hour is built this long after its end. */
const HOUR_SETTLE_MINUTES = 15;

/** The most hours one statement builds; small hours are built together. */
export const SPAN_TOTALS_MAX_PIECE_HOURS = 24;

/** Start of the UTC hour of a timestamptz expression, whatever the time zone of the session. */
const hourOf = (expr: string): string => `date_trunc('hour', ${expr}, 'UTC')`;

/** The sample weight of a span row: how many spans it stands for, 1 when stored without one. */
export const SAMPLE_WEIGHT_SQL = 'COALESCE(sample_weight, 1)';

export const ROOT_SPAN_SQL = "(parent_span_id IS NULL OR parent_span_id = '')";

/** Latency thresholds for the upper-inclusive buckets, see latencyHistogramSql. */
export const NEGATED_LATENCY_BOUNDS: readonly number[] = Object.freeze([...LATENCY_HISTOGRAM_BOUNDS_MS].reverse().map((b) => -b));

/** Latency bucket index of a span row; `bounds` is the bound NEGATED_LATENCY_BOUNDS. */
export const latencyBucketSql = (bounds: string): string =>
  `${LATENCY_HISTOGRAM_BOUNDS_MS.length} - width_bucket((-duration_ms)::float8, ${bounds}::float8[])`;

/**
 * log2 of quantumWidth (core/duration-quantum.ts) for an integer expression:
 * how many of 64, 128, 256, ... are at or below it. Whole numbers only, so no
 * logarithm can round to the wrong side of a power of two.
 */
const quantumShiftSql = (ms: string): string =>
  `width_bucket(${ms}, '{${Array.from({ length: 25 }, (_, i) => 2 ** (i + 6)).join(',')}}'::int[])`;
const WHOLE_MS = 'GREATEST(duration_ms, 0)';
/** durationQuantum of a span row. */
const QUANTUM_SQL = `((${WHOLE_MS} >> ${quantumShiftSql(WHOLE_MS)}) << ${quantumShiftSql(WHOLE_MS)})`;
/** quantumValue of the column q. */
const QUANTUM_VALUE_SQL = `q + ((1 << ${quantumShiftSql('q')}) - 1) / 2::float8`;

// ----------------------------------------------------------------------------
// Schema (standalone installs; the backend has migration 094)
// ----------------------------------------------------------------------------

export function spanTotalsSchemaSql(s: string, projectIdType: 'text' | 'uuid' = 'text'): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS ${s}.span_totals (
      project_id ${projectIdType} NOT NULL,
      hour TIMESTAMPTZ NOT NULL,
      service_name TEXT NOT NULL,
      operation_name TEXT,
      kind TEXT,
      status_code TEXT,
      root BOOLEAN NOT NULL,
      lb SMALLINT NOT NULL,
      n INTEGER NOT NULL,
      w DOUBLE PRECISION NOT NULL,
      wd DOUBLE PRECISION NOT NULL,
      mw DOUBLE PRECISION NOT NULL,
      qs INTEGER[] NOT NULL,
      ns INTEGER[] NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_span_totals_project_hour ON ${s}.span_totals (project_id, hour)`,
    `CREATE INDEX IF NOT EXISTS idx_span_totals_all_operations ON ${s}.span_totals (project_id, hour) WHERE operation_name IS NULL`,
    `CREATE INDEX IF NOT EXISTS idx_span_totals_hour ON ${s}.span_totals (hour)`,
    `CREATE TABLE IF NOT EXISTS ${s}.span_totals_hours (
      hour TIMESTAMPTZ PRIMARY KEY,
      checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS ${s}.span_totals_changes (
      project_id ${projectIdType} NOT NULL,
      hour TIMESTAMPTZ NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_span_totals_changes ON ${s}.span_totals_changes (hour, project_id)`,
  ];
}

/** The error names one of the totals tables: missing, not permitted, out of order. */
export function isSpanTotalsError(err: unknown): boolean {
  const e = err as { table?: unknown; message?: unknown } | null;
  return /span_totals/.test(`${String(e?.table)} ${String(e?.message)}`);
}

/** The totals tables are not there (an older schema): everything works from the spans. */
export function isMissingSpanTotals(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === '42P01' && isSpanTotalsError(err);
}

// ----------------------------------------------------------------------------
// Writes
// ----------------------------------------------------------------------------

/**
 * CTE of the span insert: one change per project and hour of its late spans.
 * `projects` and `times` are the array parameters of the insert. The age is
 * read from the clock of the database, the one the build goes by.
 */
export function markLateSpansSql(s: string, projects: string, times: string): string {
  return (
    `late_spans AS (INSERT INTO ${s}.span_totals_changes (project_id, hour)` +
    ` SELECT DISTINCT l.project_id, ${hourOf('l.time')} FROM UNNEST(${projects}, ${times}) AS l(project_id, time)` +
    ` WHERE l.time < clock_timestamp() - INTERVAL '${LATE_AFTER_MINUTES} minutes')`
  );
}

/** A delete from spans that also writes its changes; returns the deleted rows as `n`. */
export function markedSpanDeleteSql(s: string, deleteSql: string): string {
  return (
    `WITH gone AS (${deleteSql} RETURNING project_id, time),` +
    ` marked AS (INSERT INTO ${s}.span_totals_changes (project_id, hour) SELECT project_id, ${hourOf('time')} FROM gone GROUP BY 1, 2)` +
    ' SELECT COUNT(*)::bigint AS n FROM gone'
  );
}

/**
 * Removes the totals of the projects (and services) in the hours a delete
 * touched, after its spans are gone. The hours get a change as well: one that
 * was built while the delete ran may hold spans that arrived since.
 */
export function dropSpanTotalsSql(
  s: string,
  scope: { projects: string[]; from: Date; to: Date; services?: string[] },
): { sql: string; values: unknown[] } {
  const { projects, from, to, services } = scope;
  return {
    sql:
      `WITH gone AS (DELETE FROM ${s}.span_totals WHERE project_id = ANY($1) AND hour > $2::timestamptz - INTERVAL '1 hour' AND hour <= $3` +
      `${services ? ' AND service_name = ANY($4)' : ''} RETURNING project_id, hour)` +
      ` INSERT INTO ${s}.span_totals_changes (project_id, hour) SELECT DISTINCT project_id, hour FROM gone`,
    values: services ? [projects, from, to, services] : [projects, from, to],
  };
}

// ----------------------------------------------------------------------------
// Building
// ----------------------------------------------------------------------------

/**
 * Held by whoever builds or forgets hours, one at a time. Taken before the
 * statement that does the work, whose snapshot then has the work of the
 * previous holder. Reads, inserts and deletes of spans never take it.
 */
export const lockSpanTotalsSql = (s: string): string => `LOCK TABLE ${s}.span_totals_hours IN SHARE ROW EXCLUSIVE MODE`;

/** The chunks of spans, as the FROM and WHERE of a query; $1 is the schema. */
const SPAN_CHUNKS = "timescaledb_information.chunks c WHERE c.hypertable_schema = $1 AND c.hypertable_name = 'spans'";

/**
 * Forgets the hours (totals and changes included) that no chunk of spans
 * covers: their spans were dropped, by dropOlderThan or by a retention policy.
 */
export function forgetDroppedHoursSql(s: string): string {
  const covered = (hour: string) => `EXISTS (SELECT 1 FROM chunks WHERE range_start <= ${hour} AND range_end >= ${hour} + INTERVAL '1 hour')`;
  return (
    `WITH chunks AS MATERIALIZED (SELECT c.range_start, c.range_end FROM ${SPAN_CHUNKS}),` +
    ` gone AS (DELETE FROM ${s}.span_totals_hours h WHERE NOT ${covered('h.hour')} RETURNING h.hour),` +
    ` totals AS (DELETE FROM ${s}.span_totals t WHERE t.hour IN (SELECT hour FROM gone))` +
    ` DELETE FROM ${s}.span_totals_changes x WHERE NOT ${covered('x.hour')}`
  );
}

/**
 * The newest hours ($2 at most) to build: ended long enough ago, inside a
 * chunk (there are no spans outside) and not built. A span insert still
 * running may hold spans of the hours around its start without a change, so
 * those hours wait for it.
 */
export function missingHoursSql(s: string): string {
  return (
    `WITH closed AS MATERIALIZED (SELECT ${hourOf(
      `LEAST(clock_timestamp() - INTERVAL '${HOUR_SETTLE_MINUTES} minutes',` +
        ` (SELECT MIN(a.xact_start) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid AND a.datname = current_database()` +
        ` WHERE l.relation = '${s}.spans'::regclass AND l.mode = 'RowExclusiveLock') - INTERVAL '${LATE_AFTER_MINUTES} minutes')`,
    )} AS until),` +
    ` chunks AS MATERIALIZED (SELECT c.range_start, c.range_end FROM ${SPAN_CHUNKS})` +
    ' SELECT g.hour FROM chunks CROSS JOIN LATERAL generate_series(' +
    "to_timestamp(ceil(extract(epoch FROM range_start) / 3600) * 3600), range_end - INTERVAL '1 hour', INTERVAL '1 hour') AS g(hour)" +
    ` WHERE g.hour < (SELECT until FROM closed) AND NOT EXISTS (SELECT 1 FROM ${s}.span_totals_hours h WHERE h.hour = g.hour)` +
    ' ORDER BY g.hour DESC LIMIT $2'
  );
}

/** The built hours with changes of the project that has the newest one, newest first. */
export function changedHoursSql(s: string): string {
  return (
    `WITH changed AS MATERIALIZED (SELECT DISTINCT project_id, hour FROM ${s}.span_totals_changes x` +
    ` WHERE EXISTS (SELECT 1 FROM ${s}.span_totals_hours h WHERE h.hour = x.hour))` +
    ' SELECT project_id, hour FROM changed WHERE project_id = (SELECT project_id FROM changed ORDER BY hour DESC, project_id LIMIT 1)' +
    ' ORDER BY hour DESC LIMIT $1'
  );
}

/**
 * Builds the hours from $1 to $2 (exclusive): of every project, or of the
 * project $4 alone in hours that are built already. One statement, so the
 * spans it reads and the changes it removes belong to the same snapshot.
 */
export function buildHoursSql(s: string, oneProject: boolean): string {
  const project = oneProject ? ' AND project_id = $4' : '';
  const hours = `hour >= $1 AND hour < $2${project}`;
  const group = 'project_id, hour, service_name, kind, status_code, root, lb';
  const totals = (operation: string, from: string) =>
    ` SELECT ${group}, ${operation} AS operation_name, SUM(n)::int, SUM(w), SUM(wd), MAX(mw), array_agg(q ORDER BY q), array_agg(n::int ORDER BY q)` +
    ` FROM ${from} GROUP BY ${group}${operation === 'operation_name' ? ', operation_name' : ''}`;
  return (
    `WITH seen AS (DELETE FROM ${s}.span_totals_changes WHERE ${hours}),` +
    ` stale AS (DELETE FROM ${s}.span_totals WHERE ${hours}),` +
    (oneProject
      ? ''
      : ` built AS (INSERT INTO ${s}.span_totals_hours (hour)` +
        " SELECT generate_series($1::timestamptz, $2::timestamptz - INTERVAL '1 hour', INTERVAL '1 hour')" +
        ' ON CONFLICT (hour) DO UPDATE SET checked_at = NOW()),') +
    ` quanta AS (SELECT project_id, ${hourOf('time')} AS hour, service_name, operation_name, kind, status_code,` +
    ` ${ROOT_SPAN_SQL} AS root, ${latencyBucketSql('$3')} AS lb, ${QUANTUM_SQL} AS q,` +
    ` COUNT(*) AS n, SUM(${SAMPLE_WEIGHT_SQL}) AS w, SUM(${SAMPLE_WEIGHT_SQL} * duration_ms) AS wd, MAX(${SAMPLE_WEIGHT_SQL}) AS mw` +
    ` FROM ${s}.spans WHERE time >= $1 AND time < $2${project}` +
    ' GROUP BY project_id, 2, service_name, operation_name, kind, status_code, root, lb, q),' +
    ` all_operations AS (SELECT ${group}, q, SUM(n) AS n, SUM(w) AS w, SUM(wd) AS wd, MAX(mw) AS mw FROM quanta GROUP BY ${group}, q)` +
    ` INSERT INTO ${s}.span_totals (${group}, operation_name, n, w, wd, mw, qs, ns)` +
    `${totals('operation_name', 'quanta')} UNION ALL${totals('NULL', 'all_operations')} ORDER BY project_id, hour`
  );
}

/** The built hours to check again: a share of them that covers all within a day of refreshes, longest unchecked first. */
export function hoursToCheckSql(s: string): string {
  return (
    `SELECT hour FROM ${s}.span_totals_hours WHERE checked_at < NOW() - INTERVAL '20 hours'` +
    ` ORDER BY checked_at, hour DESC LIMIT (SELECT 1 + COUNT(*) / 1000 FROM ${s}.span_totals_hours)`
  );
}

/**
 * Counts the spans of the built hour from $1 to $2 again and writes a change
 * for every project whose totals differ. In one snapshot: a span written with
 * its change in the meantime is not a difference.
 */
export function checkHourSql(s: string): string {
  return (
    `WITH spans AS (SELECT project_id, COUNT(*) AS n, SUM(${SAMPLE_WEIGHT_SQL} * duration_ms) AS wd FROM ${s}.spans WHERE time >= $1 AND time < $2 GROUP BY 1),` +
    ` totals AS (SELECT project_id, SUM(n) AS n, SUM(wd) AS wd FROM ${s}.span_totals WHERE hour = $1 AND operation_name IS NULL GROUP BY 1),` +
    ` wrong AS (INSERT INTO ${s}.span_totals_changes (project_id, hour)` +
    ' SELECT project_id, $1 FROM spans FULL JOIN totals USING (project_id)' +
    // The sums add the same floats in another order.
    ' WHERE spans.n IS DISTINCT FROM totals.n OR ABS(spans.wd - totals.wd) > 1e-6 * GREATEST(1, spans.wd))' +
    ` UPDATE ${s}.span_totals_hours SET checked_at = NOW() WHERE hour = $1`
  );
}

/** The newest run of consecutive hours in `hours` (newest first), of at most `max`. */
export function newestRun(hours: Date[], max: number): { from: Date; to: Date } | null {
  if (hours.length === 0) return null;
  let last = 0;
  while (last + 1 < hours.length && last + 1 < max && hours[last].getTime() - hours[last + 1].getTime() === HOUR_MS) last++;
  return { from: hours[last], to: new Date(hours[0].getTime() + HOUR_MS) };
}

// ----------------------------------------------------------------------------
// Reads
// ----------------------------------------------------------------------------

/**
 * Start of the bucket of `size` (a parameter) that `column` falls in, in epoch
 * seconds. In float8, not in the numeric of extract: it is computed for every
 * quantum, and whole hours are exact in both.
 */
export const totalsBucketSql = (column: string, size: string): string =>
  `(floor(date_part('epoch', ${column}) / ${size}::float8) * ${size}::float8)::bigint`;

/** What decides whether a read can use the totals. */
export interface SpanTotalsScope {
  projects: string[];
  from?: Date;
  to?: Date;
  fromExclusive?: boolean;
}

/** Filters and buckets of a read, as far as they matter to the totals. */
interface TotalsCandidate {
  projectId?: string | string[];
  from?: Date;
  to?: Date;
  fromExclusive?: boolean;
  traceId?: unknown;
  attributeFilters?: unknown[];
  minDurationMs?: number;
  maxDurationMs?: number;
  bucketSeconds?: number;
  groupBy?: object[];
}

/** The totals scope of a read over a long range that asks for nothing the totals do not have, else null. */
export function spanTotalsScope(p: TotalsCandidate): SpanTotalsScope | null {
  const projects = p.projectId === undefined ? [] : Array.isArray(p.projectId) ? p.projectId : [p.projectId];
  if (projects.length === 0) return null;
  if (p.from && p.to && p.to.getTime() - p.from.getTime() <= SPAN_TOTALS_MIN_RANGE_MS) return null;
  if (p.traceId !== undefined || p.minDurationMs !== undefined || p.maxDurationMs !== undefined) return null;
  if (p.attributeFilters && p.attributeFilters.length > 0) return null;
  if (p.groupBy?.some((d) => 'attribute' in d)) return null;
  if (p.bucketSeconds !== undefined && p.bucketSeconds % 3600 !== 0) return null;
  return { projects, from: p.from, to: p.to, fromExclusive: p.fromExclusive };
}

/** The hours inside the scope that are built and unchanged for all its projects, oldest first. */
export function completeHoursSql(s: string, scope: SpanTotalsScope): { sql: string; values: unknown[] } {
  const values: unknown[] = [scope.projects];
  let range = '';
  if (scope.from) {
    const start = Math.ceil(scope.from.getTime() / HOUR_MS) * HOUR_MS;
    const whole = scope.fromExclusive && start === scope.from.getTime() ? start + HOUR_MS : start;
    range += ` AND h.hour >= $${values.push(new Date(whole))}`;
  }
  // The end is inclusive: a range to 10:00 has the 9 o'clock hour whole and one instant of the next.
  if (scope.to) range += ` AND h.hour < $${values.push(new Date(Math.floor(scope.to.getTime() / HOUR_MS) * HOUR_MS))}`;
  return {
    sql:
      `SELECT h.hour FROM ${s}.span_totals_hours h WHERE NOT EXISTS` +
      ` (SELECT 1 FROM ${s}.span_totals_changes x WHERE x.hour = h.hour AND x.project_id = ANY($1))${range} ORDER BY h.hour`,
    values,
  };
}

/** Where the spans of a read come from: the totals for `runs`, the spans for `raw`. Ends are exclusive, but for a missing one. */
export interface SpanTotalsPlan {
  projects: string[];
  runs: Array<{ from: Date; to: Date }>;
  raw: Array<{ from?: Date; to?: Date }>;
}

/**
 * Splits the time of a scope into runs of complete hours and everything
 * between them, so that each instant is read from exactly one place. Null
 * without a complete hour. The hours are decided once for all statements of a
 * read: an hour that changes in between is read as it was before.
 */
export function planSpanTotals(scope: SpanTotalsScope, hours: Date[]): SpanTotalsPlan | null {
  if (hours.length === 0) return null;
  let runs: Array<{ from: Date; to: Date }> = [];
  for (const hour of hours) {
    const end = new Date(hour.getTime() + HOUR_MS);
    const run = runs[runs.length - 1];
    if (run && run.to.getTime() === hour.getTime()) run.to = end;
    else runs.push({ from: hour, to: end });
  }
  if (runs.length > SPAN_TOTALS_MAX_RUNS) {
    const length = (r: { from: Date; to: Date }) => r.to.getTime() - r.from.getTime();
    const kept = new Set([...runs].sort((a, b) => length(b) - length(a)).slice(0, SPAN_TOTALS_MAX_RUNS));
    runs = runs.filter((r) => kept.has(r));
  }
  const raw: SpanTotalsPlan['raw'] = [];
  if (!scope.from || scope.from < runs[0].from) raw.push({ from: scope.from, to: runs[0].from });
  for (let i = 1; i < runs.length; i++) raw.push({ from: runs[i - 1].to, to: runs[i].from });
  raw.push({ from: runs[runs.length - 1].to });
  return { projects: scope.projects, runs, raw };
}

/**
 * The spans of a plan as a relation that stands in for the spans table: the
 * group columns, `time` (and `start_time`) at the start of the hour for rows
 * of the totals, `root`, `lb`, and the measures `n`, `w`, `e` (weight of the
 * errors), `wd`, `mw`. With `quanta` a row of the totals becomes one per
 * duration quantum `q` with its `n`, the other measures on the first of them.
 * The conditions on time, service, operation, kind and status of a read apply
 * to it unchanged. Without `operations` the read has nothing to do with
 * operation names, and takes the rows of all operations together.
 */
export function spanTotalsRelation(
  s: string,
  plan: SpanTotalsPlan,
  bind: (value: unknown) => string,
  { quanta, operations }: { quanta: boolean; operations: boolean },
): string {
  const projects = bind(plan.projects);
  const bounds = bind([...NEGATED_LATENCY_BOUNDS]);
  const error = (w: string) => `CASE WHEN status_code = 'ERROR' THEN ${w} ELSE 0 END`;
  const columns = 'service_name, operation_name, kind, status_code';
  const hours = plan.runs.map((r) => `(hour >= ${bind(r.from)} AND hour < ${bind(r.to)})`).join(' OR ');
  const first = (measure: string) => (quanta ? `CASE WHEN i = 1 THEN ${measure} ELSE 0 END` : measure);
  const totals =
    `SELECT project_id, hour AS time, hour AS start_time, ${columns}, root, lb::int AS lb,` +
    ` ${quanta ? 'u.n' : 't.n'} AS n, ${first('w')} AS w, ${first(error('w'))} AS e, ${first('wd')} AS wd, mw, ${quanta ? 'u.q' : 'NULL::int'} AS q` +
    ` FROM ${s}.span_totals t${quanta ? ' CROSS JOIN LATERAL UNNEST(t.qs, t.ns) WITH ORDINALITY AS u(q, n, i)' : ''}` +
    ` WHERE project_id = ANY(${projects}) AND operation_name IS ${operations ? 'NOT NULL' : 'NULL'} AND (${hours})`;
  const spans = plan.raw.map(
    ({ from, to }) =>
      `SELECT project_id, time, start_time, ${columns}, ${ROOT_SPAN_SQL} AS root, ${latencyBucketSql(bounds)} AS lb,` +
      ` 1 AS n, ${SAMPLE_WEIGHT_SQL} AS w, ${error(SAMPLE_WEIGHT_SQL)} AS e, ${SAMPLE_WEIGHT_SQL} * duration_ms AS wd, ${SAMPLE_WEIGHT_SQL} AS mw,` +
      ` ${QUANTUM_SQL} AS q FROM ${s}.spans WHERE project_id = ANY(${projects})` +
      (from ? ` AND time >= ${bind(from)}` : '') +
      (to ? ` AND time < ${bind(to)}` : ''),
  );
  return `(${[totals, ...spans].join(' UNION ALL ')})`;
}

/**
 * Turns rows with the columns `dims`, `n`, `w`, `e`, `wd`, `mw` and `q` into
 * one per group and quantum, with the value `v` of the quantum, the spans of
 * the group up to it (`upto`) and in all (`total`): what TOTALS_MEASURES needs
 * for percentiles. `where` limits the groups.
 */
export function rankedQuantaSql(rows: string, dims: string[], where = ''): string {
  const cols = dims.map((d) => `${d}, `).join('');
  const partition = dims.length > 0 ? `PARTITION BY ${dims.join(', ')}` : '';
  return (
    `SELECT ${cols}n, w, e, wd, mw, ${QUANTUM_VALUE_SQL} AS v,` +
    ` SUM(n) OVER (${partition} ORDER BY q ROWS UNBOUNDED PRECEDING) AS upto, SUM(n) OVER (${partition}) AS total` +
    ` FROM (SELECT ${cols}q, SUM(n)::float8 AS n, SUM(w) AS w, SUM(e) AS e, SUM(wd) AS wd, MAX(mw) AS mw` +
    ` FROM (${rows}) r${where} GROUP BY ${cols}q) g`
  );
}

/** Aggregates of a group of spans, in SQL, over one shape of row. */
export interface SpanMeasures {
  count: string;
  errors: string;
  sumMs: string;
  avgMs: string;
  estimated: string;
  /** Stored spans, whatever their weight. */
  stored: string;
  percentile(p: number): string;
  /** float8[] of p50, p95 and p99. */
  percentiles: string;
}

/** The rank rule of percentile_cont over the rows of rankedQuantaSql (quantilesOfQuanta in core/duration-quantum.ts). */
function quantaPercentileSql(p: number): string {
  const rank = `(${p}::float8 * (total - 1))`;
  const at = (bound: string) => `MIN(v) FILTER (WHERE upto > ${bound}(${rank}))`;
  const groupRank = `(${p}::float8 * (MAX(total) - 1))`;
  return `(${at('floor')} + (${at('ceil')} - ${at('floor')}) * (${groupRank} - floor(${groupRank})))`;
}

/** Over the rows of spanTotalsRelation; the percentiles over those of rankedQuantaSql. */
export const TOTALS_MEASURES: SpanMeasures = {
  count: 'SUM(w)',
  errors: 'COALESCE(SUM(e), 0)',
  sumMs: 'SUM(wd)',
  avgMs: 'SUM(wd) / SUM(w)',
  estimated: 'MAX(mw) > 1',
  stored: 'SUM(n)',
  percentile: quantaPercentileSql,
  percentiles: `ARRAY[${[0.5, 0.95, 0.99].map(quantaPercentileSql).join(', ')}]`,
};
