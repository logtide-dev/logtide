// ============================================================================
// Hourly span totals on TimescaleDB (1.9.0)
// ============================================================================
// Plain tables kept by the engine (backend migration 094):
//   span_totals          one row per project, hour, service, operation, kind,
//                        status, root and latency bucket, with the stored spans
//                        per duration quantum in two arrays (qs, ns); and the
//                        same for all operations together (operation_name null),
//                        for the reads that do not ask for one
//   span_totals_hours    the hours that are built, for every project at once,
//                        with the chunk of spans they were built from
//   span_totals_volume   spans and quanta per project and hour, to tell whether
//                        the totals save a read anything
//   span_totals_changes  (project, hour) pairs whose spans changed
//   span_totals_state    one row: the last refresh, the last write without marks
//
// An hour may be read from the totals when it is built and has no change. One
// rule keeps that true: whoever adds spans to an hour that may be built, or
// deletes spans, writes the change in the same statement as the spans. A build
// reads the spans and removes the changes it sees in one statement, so with
// one snapshot: spans it could not see leave their change behind, and the hour
// keeps being read from the spans until it is built again. The plan of a build
// is older than its snapshot, and leaves out what it took for empty (the rows
// beside a compressed chunk), so a build ends with a second look (checkHoursSql).
//
// Writers that know nothing of this break the rule: an older version still
// running during an upgrade (an older version cannot start again later: its
// migrator refuses a database with migrations it does not know), SQL by hand.
// The hours are therefore compared with the spans all the time, the last two
// days every few minutes and the others once a day. A process with the totals
// switched off says so before it writes, and then no hour is trusted.
//
// Not a continuous aggregate: its invalidations are ranges of time without a
// project, so the purge of one project would compute the hours of all of them
// again, and neither its rows nor its idea of "complete" can be corrected for
// one project.

import { LATENCY_HISTOGRAM_BOUNDS_MS } from '../../core/constants.js';
import { SPAN_TOTALS_MIN_RANGE_MS } from '../../core/duration-quantum.js';

const HOUR_MS = 3_600_000;

/**
 * A read uses the totals when its range has at least this many spans in built
 * hours, and SPAN_TOTALS_MIN_RATIO times as many as the totals have quanta of
 * operations: below that reading the spans is as fast, and exact. Measured on
 * TimescaleDB 2.29.2 (bench190, 2026-12-18): 100,000 spans at 1.39 spans per
 * quantum read 1.9 times faster from the totals; 98,000 at 1.07 and 49,000 at
 * 1.07 the same; 7,000 slower.
 */
export const SPAN_TOTALS_MIN_SPANS = 100_000;
export const SPAN_TOTALS_MIN_RATIO = 1.2;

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

/**
 * Without a refresh for this long no read trusts an hour, until the next
 * refresh: a stopped worker may be a stopped check. The marks come from
 * ingestion, so the hours themselves stay. After a write without marks they
 * are all forgotten.
 */
const SILENCE_MINUTES = 10;
/** A changed hour is built again once nothing changed it for QUIET, or when its first change is MAX old. */
const CHANGE_QUIET_MINUTES = 5;
const CHANGE_MAX_MINUTES = 30;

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
      chunk TEXT NOT NULL,
      checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS ${s}.span_totals_volume (
      project_id ${projectIdType} NOT NULL,
      hour TIMESTAMPTZ NOT NULL,
      spans BIGINT NOT NULL,
      quanta BIGINT NOT NULL,
      PRIMARY KEY (project_id, hour)
    )`,
    `CREATE TABLE IF NOT EXISTS ${s}.span_totals_changes (
      project_id ${projectIdType} NOT NULL,
      hour TIMESTAMPTZ NOT NULL,
      changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS ${s}.span_totals_state (
      only_row BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
      refreshed_at TIMESTAMPTZ,
      unmarked_at TIMESTAMPTZ
    )`,
    `INSERT INTO ${s}.span_totals_state DEFAULT VALUES ON CONFLICT DO NOTHING`,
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
  // from '-infinity': every hour up to `to` (a delete with no lower bound).
  scope: { projects: string[]; from: Date | '-infinity'; to: Date; services?: string[] },
): { sql: string; values: unknown[] } {
  const { projects, from, to, services } = scope;
  const hours = "project_id = ANY($1) AND hour > $2::timestamptz - INTERVAL '1 hour' AND hour <= $3";
  return {
    sql:
      `WITH gone AS (DELETE FROM ${s}.span_totals WHERE ${hours}${services ? ' AND service_name = ANY($4)' : ''} RETURNING project_id, hour)` +
      (services ? '' : `, volume AS (DELETE FROM ${s}.span_totals_volume WHERE ${hours})`) +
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

const SILENCE = `INTERVAL '${SILENCE_MINUTES} minutes'`;

/** Whether the hours can be trusted: somebody looked after them lately, and nobody wrote without marks. */
const TRUSTED = `refreshed_at > NOW() - ${SILENCE} AND unmarked_at IS NULL`;

/** Forgets every hour after a write without marks. Their totals stay, unread, until the hours are built again. */
export const forgetUntrustedHoursSql = (s: string): string =>
  `DELETE FROM ${s}.span_totals_hours WHERE EXISTS (SELECT 1 FROM ${s}.span_totals_state WHERE unmarked_at IS NOT NULL)`;

/**
 * Starts a refresh, after forgetUntrustedHoursSql; no row while a process
 * that writes without marks may still be running (it says so every minute).
 */
export const startRefreshSql = (s: string): string =>
  `UPDATE ${s}.span_totals_state SET refreshed_at = NOW(), unmarked_at = NULL` +
  ` WHERE unmarked_at IS NULL OR unmarked_at < NOW() - ${SILENCE} RETURNING only_row`;

/** Says that the refresh goes on; no row when it was away for too long to go on with what it knows. */
export const continueRefreshSql = (s: string): string => `UPDATE ${s}.span_totals_state SET refreshed_at = NOW() WHERE ${TRUSTED} RETURNING only_row`;

/** Committed before spans are written or deleted without marks: from here on no read trusts an hour. */
export const noteUnmarkedWritesSql = (s: string): string => `UPDATE ${s}.span_totals_state SET unmarked_at = NOW()`;

/** Empties the totals, for an install that does not want them. */
export const emptySpanTotalsSql = (s: string): string =>
  `TRUNCATE ${s}.span_totals, ${s}.span_totals_hours, ${s}.span_totals_volume, ${s}.span_totals_changes`;

/** The chunks of spans, as the FROM and WHERE of a query; $1 is the schema. */
const SPAN_CHUNKS = "timescaledb_information.chunks c WHERE c.hypertable_schema = $1 AND c.hypertable_name = 'spans'";
const CHUNKS_CTE = `chunks AS MATERIALIZED (SELECT c.chunk_name::text AS chunk, c.range_start, c.range_end FROM ${SPAN_CHUNKS})`;

/**
 * Forgets the hours (totals and changes included) whose chunk of spans is
 * gone: dropped by dropOlderThan or by a retention policy. Also when a late
 * span made a new chunk for the same time.
 */
export function forgetDroppedHoursSql(s: string): string {
  const covered = (hour: string) => `SELECT 1 FROM chunks WHERE range_start <= ${hour} AND range_end >= ${hour} + INTERVAL '1 hour'`;
  return (
    `WITH ${CHUNKS_CTE},` +
    ` gone AS (DELETE FROM ${s}.span_totals_hours h WHERE NOT EXISTS (${covered('h.hour')} AND chunk = h.chunk) RETURNING h.hour),` +
    // Totals can outlive their hour (forgetUntrustedHoursSql), but not their chunk.
    ` volume AS (DELETE FROM ${s}.span_totals_volume v WHERE v.hour IN (SELECT hour FROM gone) OR NOT EXISTS (${covered('v.hour')}) RETURNING v.hour),` +
    ` totals AS (DELETE FROM ${s}.span_totals t WHERE t.hour IN (SELECT hour FROM gone UNION SELECT hour FROM volume))` +
    ` DELETE FROM ${s}.span_totals_changes x WHERE NOT EXISTS (${covered('x.hour')})`
  );
}

/**
 * The newest hours ($2 at most) to build: ended long enough ago, inside a
 * chunk (there are no spans outside), not built and not in $3 (too slow). A span insert still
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
    ` ${CHUNKS_CTE}` +
    ' SELECT g.hour FROM chunks CROSS JOIN LATERAL generate_series(' +
    "to_timestamp(ceil(extract(epoch FROM range_start) / 3600) * 3600), range_end - INTERVAL '1 hour', INTERVAL '1 hour') AS g(hour)" +
    ` WHERE g.hour < (SELECT until FROM closed) AND NOT EXISTS (SELECT 1 FROM ${s}.span_totals_hours h WHERE h.hour = g.hour)` +
    ' AND g.hour <> ALL($3::timestamptz[]) ORDER BY g.hour DESC LIMIT $2'
  );
}

/**
 * The built hours to build again for one project, newest first: those that are
 * quiet, or have waited for long enough. Late spans often come as a trickle,
 * and an hour costs the same for one span as for all. The project is the one
 * with the change that has waited longest. Pairs of $2 (projects) and $3
 * (hours) are left out: too slow for now.
 */
export function changedHoursSql(s: string): string {
  return (
    `WITH due AS MATERIALIZED (SELECT project_id, hour, MIN(changed_at) AS since FROM ${s}.span_totals_changes x` +
    ` WHERE EXISTS (SELECT 1 FROM ${s}.span_totals_hours h WHERE h.hour = x.hour)` +
    ' AND (project_id::text, hour) NOT IN (SELECT * FROM UNNEST($2::text[], $3::timestamptz[])) GROUP BY project_id, hour' +
    ` HAVING MAX(changed_at) < NOW() - INTERVAL '${CHANGE_QUIET_MINUTES} minutes' OR MIN(changed_at) < NOW() - INTERVAL '${CHANGE_MAX_MINUTES} minutes')` +
    ' SELECT project_id, hour FROM due WHERE project_id = (SELECT project_id FROM due ORDER BY since, project_id LIMIT 1)' +
    ' ORDER BY hour DESC LIMIT $1'
  );
}

/**
 * Builds the hours from $1 to $2 (exclusive): of every project ($4 is then the
 * schema), or of the project $4 alone in hours that are built already. One
 * statement, so the spans it reads and the changes it removes belong to the
 * same snapshot. In the same transaction checkHoursSql must follow.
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
      : ` ${CHUNKS_CTE.replace('$1', '$4')},` +
        ` built AS (INSERT INTO ${s}.span_totals_hours (hour, chunk) SELECT g.hour, c.chunk` +
        " FROM generate_series($1::timestamptz, $2::timestamptz - INTERVAL '1 hour', INTERVAL '1 hour') g(hour)" +
        ' JOIN chunks c ON c.range_start <= g.hour AND c.range_end > g.hour' +
        // Another process may have built them since the list was read.
        ' ON CONFLICT (hour) DO UPDATE SET chunk = EXCLUDED.chunk, checked_at = NOW()),') +
    ` quanta AS (SELECT project_id, ${hourOf('time')} AS hour, service_name, operation_name, kind, status_code,` +
    ` ${ROOT_SPAN_SQL} AS root, ${latencyBucketSql('$3')} AS lb, ${QUANTUM_SQL} AS q,` +
    ` COUNT(*) AS n, SUM(${SAMPLE_WEIGHT_SQL}) AS w, SUM(${SAMPLE_WEIGHT_SQL} * duration_ms) AS wd, MAX(${SAMPLE_WEIGHT_SQL}) AS mw` +
    ` FROM ${s}.spans WHERE time >= $1 AND time < $2${project}` +
    ' GROUP BY project_id, 2, service_name, operation_name, kind, status_code, root, lb, q),' +
    ` all_operations AS (SELECT ${group}, q, SUM(n) AS n, SUM(w) AS w, SUM(wd) AS wd, MAX(mw) AS mw FROM quanta GROUP BY ${group}, q),` +
    ` old_volume AS (DELETE FROM ${s}.span_totals_volume v WHERE ${hours} AND NOT EXISTS` +
    ' (SELECT 1 FROM quanta g WHERE g.project_id = v.project_id AND g.hour = v.hour)),' +
    ` volume AS (INSERT INTO ${s}.span_totals_volume (project_id, hour, spans, quanta)` +
    ' SELECT project_id, hour, SUM(n), COUNT(*) FROM quanta GROUP BY project_id, hour' +
    ' ON CONFLICT (project_id, hour) DO UPDATE SET spans = EXCLUDED.spans, quanta = EXCLUDED.quanta)' +
    ` INSERT INTO ${s}.span_totals (${group}, operation_name, n, w, wd, mw, qs, ns)` +
    `${totals('operation_name', 'quanta')} UNION ALL${totals('NULL', 'all_operations')} ORDER BY project_id, hour`
  );
}

/**
 * The built hours to compare with the spans again, longest unchecked first
 * and then newest first (newestRun takes hours checked together): with
 * `recent` those of the last two days, which an older version next to this
 * one writes to, else the others. At most $1.
 */
export function hoursToCheckSql(s: string, recent: boolean): string {
  return (
    `SELECT hour FROM ${s}.span_totals_hours WHERE hour ${recent ? '>=' : '<'} NOW() - INTERVAL '48 hours'` +
    ` AND checked_at < NOW() - INTERVAL '${recent ? '2 minutes' : '20 hours'}' ORDER BY checked_at, hour DESC LIMIT $1`
  );
}

/**
 * Compares the totals of the built hours from $1 to $2 (of the project $3 alone
 * with `oneProject`) with the spans, and writes a change for those that differ.
 * In one snapshot: a span written with its change is not a difference, and an
 * hour that has a change already is not looked at.
 */
export function checkHoursSql(s: string, oneProject = false): string {
  const project = oneProject ? ' AND project_id = $3' : '';
  return (
    `WITH spans AS (SELECT project_id, ${hourOf('time')} AS hour, COUNT(*) AS n, SUM(${SAMPLE_WEIGHT_SQL} * duration_ms) AS wd` +
    ` FROM ${s}.spans WHERE time >= $1 AND time < $2${project} GROUP BY 1, 2),` +
    ` totals AS (SELECT project_id, hour, SUM(n) AS n, SUM(wd) AS wd FROM ${s}.span_totals` +
    ` WHERE hour >= $1 AND hour < $2${project} AND operation_name IS NULL GROUP BY 1, 2),` +
    ` wrong AS (INSERT INTO ${s}.span_totals_changes (project_id, hour)` +
    ' SELECT project_id, hour FROM spans FULL JOIN totals USING (project_id, hour)' +
    // The sums add the same floats in another order.
    ' WHERE (spans.n IS DISTINCT FROM totals.n OR ABS(spans.wd - totals.wd) > 1e-6 * GREATEST(1, spans.wd))' +
    ` AND NOT EXISTS (SELECT 1 FROM ${s}.span_totals_changes x WHERE x.project_id = COALESCE(spans.project_id, totals.project_id)` +
    ' AND x.hour = COALESCE(spans.hour, totals.hour)))' +
    ` UPDATE ${s}.span_totals_hours SET checked_at = NOW() WHERE hour >= $1 AND hour < $2${oneProject ? ' AND FALSE' : ''}`
  );
}

/** Forgets the built hours from $1 to $2: read from the spans until they are built again. */
export const forgetHoursSql = (s: string): string => `DELETE FROM ${s}.span_totals_hours WHERE hour >= $1 AND hour < $2`;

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
  /** The buckets are hours or days of the time zone of the session. */
  calendar?: boolean;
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
  durationComparisons?: unknown[];
  bucketSeconds?: number;
  bucket?: string;
  groupBy?: object[];
}

/** The totals scope of a read over a long range that asks for nothing the totals do not have, else null. */
export function spanTotalsScope(p: TotalsCandidate): SpanTotalsScope | null {
  const projects = p.projectId === undefined ? [] : Array.isArray(p.projectId) ? p.projectId : [p.projectId];
  if (projects.length === 0) return null;
  if (p.from && p.to && p.to.getTime() - p.from.getTime() <= SPAN_TOTALS_MIN_RANGE_MS) return null;
  if (p.traceId !== undefined || p.minDurationMs !== undefined || p.maxDurationMs !== undefined) return null;
  if (p.durationComparisons && p.durationComparisons.length > 0) return null;
  if (p.attributeFilters && p.attributeFilters.length > 0) return null;
  if (p.groupBy?.some((d) => 'attribute' in d)) return null;
  if (p.bucketSeconds !== undefined && p.bucketSeconds % 3600 !== 0) return null;
  const calendar = p.bucket !== undefined && p.bucketSeconds === undefined;
  return { projects, from: p.from, to: p.to, fromExclusive: p.fromExclusive, ...(calendar ? { calendar } : {}) };
}

/**
 * One row: `worth`, whether the totals save a read of the scope much, and
 * `hours`, those inside the scope that are built and unchanged for all its
 * projects, oldest first (none unless worth). The decision depends on the
 * projects and the range alone, not on what is asked of them or on the
 * changes of the moment, so the parts of a page agree; with `decided` it was
 * taken before (and is cached by the engine).
 */
export function completeHoursSql(
  s: string,
  scope: SpanTotalsScope,
  minSpans = SPAN_TOTALS_MIN_SPANS,
  decided = false,
): { sql: string; values: unknown[] } {
  const values: unknown[] = [scope.projects];
  let range = '';
  if (scope.from) {
    const start = Math.ceil(scope.from.getTime() / HOUR_MS) * HOUR_MS;
    const whole = scope.fromExclusive && start === scope.from.getTime() ? start + HOUR_MS : start;
    range += ` AND hour >= $${values.push(new Date(whole))}`;
  }
  // The end is inclusive: a range to 10:00 has the 9 o'clock hour whole and one instant of the next.
  if (scope.to) range += ` AND hour < $${values.push(new Date(Math.floor(scope.to.getTime() / HOUR_MS) * HOUR_MS))}`;
  const worth =
    minSpans > 0 && !decided
      ? `(SELECT COALESCE(SUM(spans) >= $${values.push(minSpans)}::bigint AND SUM(spans) >= ${SPAN_TOTALS_MIN_RATIO} * SUM(quanta), FALSE)` +
        ` FROM ${s}.span_totals_volume WHERE project_id = ANY($1)${range})`
      : 'TRUE';
  // Where the local hour does not start with the hour of the totals, its spans belong to two buckets.
  const calendar = scope.calendar ? ' AND extract(timezone FROM hour)::int % 3600 = 0' : '';
  return {
    sql:
      `SELECT w.worth, CASE WHEN w.worth THEN ARRAY(SELECT hour FROM ${s}.span_totals_hours h` +
      ` WHERE EXISTS (SELECT 1 FROM ${s}.span_totals_state WHERE ${TRUSTED})` +
      ` AND NOT EXISTS (SELECT 1 FROM ${s}.span_totals_changes x WHERE x.hour = h.hour AND x.project_id = ANY($1))${range}${calendar} ORDER BY hour)` +
      ` ELSE '{}' END AS hours FROM (SELECT ${worth} AS worth) w`,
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
