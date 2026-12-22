// ============================================================================
// ClickHouse: the tables by start hour of traces-by-hour.ts, and their SQL
// ============================================================================
// Names, layouts and statements only. What may be read when, and who writes
// what in which order, is in traces-by-hour.ts and trace-totals.ts.

import { toDateTime64 } from './query-translator.js';

export const HOURLY = 'traces_hourly';
export const HOURLY_KEYS = 'traces_hourly_keys';
export const HOURLY_NEW = 'traces_hourly_new';
export const HOURLY_SPLIT = 'traces_hourly_split';
export const HOURLY_STATE = 'traces_hourly_state';
export const HOURLY_TOTALS = 'traces_hourly_totals';
export const HOURLY_TOUCHED = 'traces_hourly_touched';
export const HOURLY_LOCK = 'traces_hourly_lock';

export const HOUR_MS = 3_600_000;
/** The duration of a trace in ms. 64 bit: 32 wrap at 49.7 days. */
export function traceDurationSql(start: string, end: string): string {
  return `toUInt64(greatest(0, dateDiff('millisecond', ${start}, ${end})))`;
}
/**
 * The totals hold the longest duration in 32 bits. This value stands for it or
 * anything longer: a read counts such an hour from the traces.
 */
export const LONGEST_TOTALLED_MS = 2 ** 32 - 1;
/** The hour number of an instant. */
export const traceHour = (ms: number): number => Math.max(-(2 ** 31), Math.min(2 ** 31 - 1, Math.trunc(ms / HOUR_MS)));
const hourOfSql = (column: string): string => `toInt32(intDiv(toUnixTimestamp64Milli(${column}), ${HOUR_MS}))`;
export const HOUR_SQL = hourOfSql('start_time');
const THIS_HOUR_SQL = hourOfSql('now64(3)');
export const HASH_SQL = 'sipHash64(project_id, trace_id)';
/** Order of arrival: the millisecond of the flush, then the row in it. Never 0. */
const SEQ_SQL = 'toUInt64(toUnixTimestamp64Milli(now64(3))) * 1000000 + least(rowNumberInAllBlocks(), 999999)';

// No partition key: one insert block may touch at most 100 partitions, and a
// flush carries the traces of every project, whatever their clock says.
// Deletes select by end, while the table is sorted by start hour: this lets a delete skip every granule that ends after its cutoff.
const END_INDEX_DEFINITION = 'end_min end_time TYPE minmax GRANULARITY 1';
const END_INDEX = `INDEX ${END_INDEX_DEFINITION}`;
/** For traces_hourly tables created without END_INDEX; parts written before it get it with their next merge. */
export const ADD_END_INDEX = `ALTER TABLE ${HOURLY} ADD INDEX IF NOT EXISTS ${END_INDEX_DEFINITION}`;

export const TABLES: Record<string, string> = {
  [HOURLY]: `(
      project_id String,
      hour Int32,
      trace_id String,
      organization_id SimpleAggregateFunction(anyLast, Nullable(String)),
      service_name SimpleAggregateFunction(any, LowCardinality(String)),
      root_service_name SimpleAggregateFunction(anyLast, Nullable(String)),
      root_operation_name SimpleAggregateFunction(anyLast, Nullable(String)),
      start_time SimpleAggregateFunction(min, DateTime64(3)),
      end_time SimpleAggregateFunction(max, DateTime64(3)),
      span_count SimpleAggregateFunction(sum, UInt64),
      error SimpleAggregateFunction(max, UInt8),
      seq SimpleAggregateFunction(min, UInt64) CODEC(T64, ZSTD),
      root_seq SimpleAggregateFunction(max, UInt64) CODEC(T64, ZSTD),
      ${END_INDEX}
    ) ENGINE = AggregatingMergeTree ORDER BY (project_id, hour, trace_id)`,
  [HOURLY_KEYS]: `(key_hash UInt64, hour Int32, end_time SimpleAggregateFunction(max, DateTime64(3)))
    ENGINE = AggregatingMergeTree ORDER BY (key_hash, hour) SETTINGS index_granularity = 128`,
  [HOURLY_NEW]: '(project_id String, trace_id String) ENGINE = MergeTree ORDER BY (project_id, trace_id)',
  [HOURLY_SPLIT]: `(project_id String, hour Int32, trace_id String, first_hour SimpleAggregateFunction(min, Int32))
    ENGINE = AggregatingMergeTree ORDER BY (project_id, hour, trace_id)`,
  // ready: name is the id of the build, value the first complete hour.
  // floor: a delete reached the hours before value, of project name or of all ('*').
  // gap:   hour value of project name lacks rows.  audit: last block of traces checked.
  // seen:  second up to which the audit touched what arrived.
  // totals: the totals of hour slot cover every project, in build name.
  // keeper: until this millisecond one process works on the totals.
  [HOURLY_STATE]: `(step String, name String, value Int64, at DateTime DEFAULT now(), slot Int64 DEFAULT if(step = 'gap', value, 0))
    ENGINE = ReplacingMergeTree(value) ORDER BY (step, name, slot)`,
  // One row per project and hour: the traces that start in it, also by service,
  // root and error (empty when they are too many: detailed is 0 then). A row is
  // good for nothing unless its token is the current one, see trace-totals.ts.
  [HOURLY_TOTALS]: `(
      project_id String, hour Int32, token UInt64, id UInt64, at DateTime64(3),
      traces UInt64, errors UInt64, spans UInt64, duration_sum UInt64, duration_max UInt32, detailed UInt8,
      details Nested(service_name LowCardinality(String), root_service_name LowCardinality(String), root_operation_name LowCardinality(String),
        error UInt8, traces UInt64, spans UInt64, duration_sum UInt64, duration_max UInt32)
    ) ENGINE = ReplacingMergeTree(at) ORDER BY (project_id, hour) SETTINGS index_granularity = 256`,
  [HOURLY_TOUCHED]: `(project_id String, hour Int32, token SimpleAggregateFunction(sum, UInt64), last SimpleAggregateFunction(max, DateTime64(3)))
    ENGINE = AggregatingMergeTree ORDER BY (project_id, hour)`,
};
export const VIEWS: Record<string, string> = {
  [`${HOURLY}_mv`]: `TO ${HOURLY} AS SELECT project_id, ${HOUR_SQL} AS hour, trace_id, organization_id, service_name,
      root_service_name, root_operation_name, start_time, end_time, span_count, error, ${SEQ_SQL} AS seq,
      if(root_service_name IS NULL AND root_operation_name IS NULL, 0, seq) AS root_seq FROM traces`,
  [`${HOURLY_KEYS}_mv`]: `TO ${HOURLY_KEYS} AS SELECT ${HASH_SQL} AS key_hash, ${HOUR_SQL} AS hour, end_time FROM traces`,
  [`${HOURLY_NEW}_mv`]: `TO ${HOURLY_NEW} AS SELECT project_id, trace_id FROM traces`,
};
/** Left by unreleased versions of this file. Views first. */
export const OBSOLETE = [
  'traces_by_hour_mv', 'trace_hours_mv', 'traces_arrived_mv', 'traces_by_hour_state', 'traces_by_hour_lock', 'traces_by_hour_snapshot',
  'traces_by_hour', 'trace_hours', 'traces_arrived', 'traces_split',
];

/**
 * Records every hour of the traces that `source` selects (project_id, trace_id)
 * and that have several. The first hour may be older than the keys: the
 * nightly retention removes the keys of the hours it reached, while `traces`
 * may still hold the trace merged with its first partial. The split rows
 * already stored remember it.
 */
export const recordSplitsSql = (source: string): string =>
  `INSERT INTO ${HOURLY_SPLIT} (project_id, hour, trace_id, first_hour)
   SELECT project_id, arrayJoin(hours), trace_id, first
   FROM (SELECT DISTINCT project_id, trace_id, ${HASH_SQL} AS h FROM (${source})) AS arrived
   INNER JOIN (
     SELECT h, groupUniqArray(hour) AS hours, min(f) AS first FROM (
       SELECT key_hash AS h, hour, hour AS f FROM ${HOURLY_KEYS} WHERE key_hash IN (SELECT ${HASH_SQL} FROM (${source}))
       UNION ALL SELECT ${HASH_SQL} AS h, hour, first_hour AS f FROM ${HOURLY_SPLIT} WHERE trace_id IN (SELECT trace_id FROM (${source}))
     ) GROUP BY h HAVING length(hours) > 1
   ) AS known USING (h) SETTINGS max_threads = 2`;

/** The hour up to which a delete reached a project: FLOOR_SQL, in a SELECT that begins WITH FLOORS_SQL. */
const FLOORS_SQL =
  "(SELECT (arrayPushBack(groupArray(name), ''), arrayPushBack(groupArray(value), toInt64(0)), max(if(name = '*', value, 0)))" +
  ` FROM ${HOURLY_STATE} FINAL WHERE step = 'floor') AS floors`;
const FLOOR_SQL = 'greatest(floors.3, transform(project_id, floors.1, floors.2, toInt64(0)))';
/**
 * The same from parameters {f_star}, {f_names} and {f_values} (floorParams):
 * a WITH of a statement with many subqueries is evaluated in each of them,
 * which makes settle, run before many reads, slower.
 */
const BOUND_FLOOR_SQL = 'greatest({f_star:Int64}, transform(project_id, {f_names:Array(String)}, {f_values:Array(Int64)}, toInt64(0)))';
/** Parameters of BOUND_FLOOR_SQL from the floors of the state table. */
export function floorParams(floors: { name: string; value: number | string }[]): Record<string, unknown> {
  const own = floors.filter((f) => f.name !== '*');
  return {
    f_star: Number(floors.find((f) => f.name === '*')?.value ?? 0),
    f_names: ['', ...own.map((f) => f.name)], f_values: [0, ...own.map((f) => Number(f.value))],
  };
}

const TOUCH_SQL = `INSERT INTO ${HOURLY_TOUCHED} (project_id, hour, token, last) SELECT p, h, rand64(), now64(3)`;

/**
 * Touches the closed hours whose totals the traces that `source` selects
 * (project_id, trace_id) may change. Runs before recordSplitsSql of the same
 * source, because it compares with what was known until then. Of a trace that
 * is the hour it starts in, and every hour in which it was not yet known to be
 * split from an earlier start: there it may have been counted. A trace that
 * goes on for days so touches one hour with each flush and not all of its
 * hours. After a delete it starts in its first hour that the delete left;
 * of a trace that a delete cut, every hour is touched when that first hour
 * moves, since which of its partials are left depends on what `traces` had
 * merged. A cut trace that goes on in later hours touches as any other.
 * `all` takes every hour of the traces. Needs floorParams.
 */
export const touchArrivedSql = (source: string, all = false): string =>
  `${TOUCH_SQL} FROM (
     SELECT DISTINCT project_id AS p, h FROM (
       SELECT * FROM (
         SELECT arrived.project_id AS project_id, arrived.trace_id AS trace_id, arrayMin(hours) AS first,
           arrayFilter(x -> x >= ${BOUND_FLOOR_SQL}, hours) AS live, arrayJoin(live) AS h
         FROM (SELECT DISTINCT project_id, trace_id, ${HASH_SQL} AS k FROM (${source})) AS arrived
         INNER JOIN (
           SELECT key_hash AS k, groupUniqArray(hour) AS hours FROM ${HOURLY_KEYS}
           WHERE key_hash IN (SELECT ${HASH_SQL} FROM (${source})) GROUP BY k HAVING min(hour) < ${THIS_HOUR_SQL}
         ) AS known USING (k)
       ) AS t LEFT JOIN (
         SELECT project_id, hour AS h, trace_id, min(first_hour) AS before, 1 AS was_split FROM ${HOURLY_SPLIT}
         WHERE trace_id IN (SELECT trace_id FROM (${source})) GROUP BY project_id, h, trace_id
       ) AS s USING (project_id, h, trace_id)
     ) AS ts LEFT JOIN (
       SELECT project_id, trace_id, minIf(hour, hour >= ${BOUND_FLOOR_SQL}) AS known_live, countIf(hour >= ${BOUND_FLOOR_SQL}) > 0 AS has_live FROM ${HOURLY_SPLIT}
       WHERE trace_id IN (SELECT trace_id FROM (${source})) GROUP BY project_id, trace_id
     ) AS k USING (project_id, trace_id)
     WHERE h < ${THIS_HOUR_SQL} AND (${all ? '1' : `h = arrayMin(live) OR was_split = 0 OR before > first OR (least(first, if(was_split = 1, before, first)) < ${BOUND_FLOOR_SQL} AND (has_live = 0 OR arrayMin(live) < known_live))`})
   ) SETTINGS max_threads = 2`;

/**
 * Touches the hours of the partials, of the traces that `source` selects, whose
 * keys are in the parts {fresh} of the keys: those stored while splits were
 * recorded. After a merge of the keys that is more hours, never fewer.
 */
export const touchStoredSql = (source: string): string =>
  `${TOUCH_SQL} FROM (
     SELECT DISTINCT project_id AS p, hour AS h FROM (SELECT DISTINCT project_id, ${HASH_SQL} AS k FROM (${source})) AS arrived
     INNER JOIN (
       SELECT key_hash AS k, hour FROM ${HOURLY_KEYS}
       WHERE _part IN {fresh:Array(String)} AND key_hash IN (SELECT ${HASH_SQL} FROM (${source}))
     ) AS stored USING (k)
     WHERE h < ${THIS_HOUR_SQL}
   ) SETTINGS max_threads = 2`;

/**
 * Touches the hours in which traces that started before {f:Int32} may start
 * once a delete took their first partials, and the hours at or above it of
 * partials that the delete takes by their end (`ended`): those end before they
 * start.
 */
export const touchCutSql = (project: string, ended: string): string =>
  `${TOUCH_SQL} FROM (SELECT DISTINCT p, h FROM (
     SELECT project_id AS p, min(hour) AS h FROM ${HOURLY_SPLIT} WHERE ${project} AND hour >= {f:Int32} GROUP BY project_id, trace_id HAVING min(first_hour) < {f:Int32}
     UNION ALL SELECT project_id, hour FROM ${HOURLY} WHERE ${project} AND hour >= {f:Int32} AND ${ended}))`;

/** Touches the hours that hold a trace longer than the totals can name. */
export const TOUCH_LONG_SQL =
  `${TOUCH_SQL} FROM (SELECT DISTINCT project_id AS p, ${HOUR_SQL} AS h FROM traces FINAL` +
  ` WHERE ${traceDurationSql('start_time', 'end_time')} >= ${LONGEST_TOTALLED_MS}) SETTINGS max_threads = 2`;

/** Touches hours of one project. */
export const TOUCH_HOURS_SQL = `${TOUCH_SQL} FROM (SELECT {p:String} AS p, arrayJoin({hours:Array(Int32)}) AS h)`;

/** Hours from the first to the second, both included. */
export type HourSpan = [number, number];

/** The predicate "`column` is in one of the spans", bound as p_h<n>; the primary index can use it. */
export function inHoursSql(column: string, spans: HourSpan[], queryParams: Record<string, unknown>): string {
  return `(${spans.map(([a, b], i) => {
    queryParams[`p_h${i}`] = a;
    queryParams[`p_h${i}e`] = b;
    return `${column} >= {p_h${i}:Int32} AND ${column} <= {p_h${i}e:Int32}`;
  }).join(' OR ')})`;
}

/**
 * Writes the totals of the hours in `spans` that rest: an hour touched less
 * than {quiet} ago may still lack the rows of that arrival, and is left out.
 * So are the hours that a delete reached: nobody reads them, and a project may
 * be purged twice in one hour. Of every project, or of the pairs of project
 * {zp} and hour {zh} only, which get a row even if nothing starts in them any
 * more (p_pids are their projects).
 */
export function buildTotalsSql(spans: HourSpan[], projects: boolean, queryParams: Record<string, unknown>, floor: number): string {
  const range = { from: new Date(spans[0][0] * HOUR_MS), to: new Date((spans[spans.length - 1][1] + 1) * HOUR_MS - 1) };
  queryParams.p_from = toDateTime64(range.from);
  queryParams.p_to = toDateTime64(range.to);
  const source = tracesOfRangeSql(range, projects, queryParams, floor, spans);
  const detail = ['service_name', 'root_service_name', 'root_operation_name', 'error', 'traces', 'spans', 'duration_sum', 'duration_max'];
  return (
    `INSERT INTO ${HOURLY_TOTALS} (project_id, hour, token, id, at, traces, errors, spans, duration_sum, duration_max, detailed, ${detail.map((d) => `details.${d}`).join(', ')})` +
    ` WITH ${FLOORS_SQL} SELECT project_id, hour, sipHash64({build:String}) + touch, sipHash64({run:String}, project_id, hour), now64(3), t_n, t_e, t_s, t_ms, t_max,` +
    ` groups <= {most:UInt32}, ${detail.map((_, i) => `if(groups <= {most:UInt32}, arrayMap(x -> x.${i + 1}, list), [])`).join(', ')} FROM (` +
    'SELECT project_id, hour, sum(n) AS t_n, sumIf(n, e = 1) AS t_e, sum(s) AS t_s, sum(ms) AS t_ms, max(ms_max) AS t_max, countIf(n > 0) AS groups,' +
    ` groupArrayIf(${MAX_DETAILS})((service, root_service, root_operation, e, n, s, ms, ms_max), n > 0) AS list FROM (` +
    `SELECT project_id, ${HOUR_SQL} AS hour, toString(service_name) AS service, ifNull(root_service_name, '') AS root_service,` +
    ` ifNull(root_operation_name, '') AS root_operation, error AS e, count() AS n, sum(span_count) AS s, sum(duration_ms) AS ms, least(max(duration_ms), ${LONGEST_TOTALLED_MS}) AS ms_max` +
    ` FROM ${source} GROUP BY project_id, hour, service, root_service, root_operation, e` +
    (projects ? " UNION ALL SELECT z.1, z.2, '', '', '', 0, 0, 0, 0, 0 FROM (SELECT arrayJoin(arrayZip({zp:Array(String)}, {zh:Array(Int32)})) AS z)" : '') +
    `) GROUP BY project_id, hour) AS counted LEFT JOIN (SELECT project_id, hour, sum(token) AS touch, max(last) AS touched FROM ${HOURLY_TOUCHED}` +
    ` WHERE ${inHoursSql('hour', spans, queryParams)} GROUP BY project_id, hour) AS t USING (project_id, hour)` +
    ` WHERE touched < now64(3) - toIntervalMillisecond({quiet:UInt32}) AND hour >= ${FLOOR_SQL}` +
    (projects ? ' AND has(arrayZip({zp:Array(String)}, {zh:Array(Int32)}), (project_id, hour))' : '') + ' SETTINGS max_threads = 2'
  );
}
/** Most groups of service, root and error kept per project and hour. */
export const MAX_DETAILS = 5_000;

const SUMMARY = ['project_id', 'trace_id', 'organization_id', 'service_name', 'root_service_name', 'root_operation_name', 'start_time', 'end_time', 'span_count', 'error'];
const DURATION_SQL = `${traceDurationSql('t_start_time', 't_end_time')} AS duration_ms`;

/**
 * The rows of `traces FINAL` whose merged start is inside the range bound as
 * p_from and p_to, read by hour. `projects` scopes the read to p_pids; `floor`
 * is the hour up to which a delete reached (TracesByHour.read gives it).
 * `spans`, ascending, keeps only the traces that start in those hours.
 */
export function tracesOfRangeSql(range: { from: Date; to: Date }, projects: boolean, queryParams: Record<string, unknown>, floor: number, spans?: HourSpan[]): string {
  queryParams.p_floor = floor;
  queryParams.p_from_hour = spans ? spans[0][0] : traceHour(range.from.getTime());
  queryParams.p_to_hour = traceHour(range.to.getTime());
  const project = projects ? 'project_id IN {p_pids:Array(String)}' : '1';
  const hours = spans ? inHoursSql('hour', spans, queryParams) : 'hour >= {p_from_hour:Int32} AND hour <= {p_to_hour:Int32}';
  const started = (column: string) => `${column} >= {p_from:DateTime64(3)} AND ${column} <= {p_to:DateTime64(3)}`;
  // A row of the first part starts in its own hour. The others may start in an hour left out.
  const startedIn = (column: string) => started(column) + (spans ? ` AND ${inHoursSql(hourOfSql(column), spans, queryParams)}` : '');
  const names = SUMMARY;
  const split = `FROM ${HOURLY_SPLIT} WHERE ${project} AND ${hours}`;
  // Hashes compare much faster than ids. The first part leaves out exactly the
  // rows that the second one takes up, so equal hashes, or one trace id in two
  // projects, only move a trace from one to the other.
  const maybeSplit = `cityHash64(trace_id) IN (SELECT cityHash64(trace_id) ${split})`;
  return (
    `(SELECT ${names.map((n) => `t_${n} AS ${n}`).join(', ')}, ${DURATION_SQL} FROM (` +
    `SELECT ${names.map((n) => `${n} AS t_${n}`).join(', ')} FROM ${HOURLY} FINAL WHERE ${project} AND ${hours} AND ${started('start_time')}` +
    ` AND NOT (hour IN (SELECT hour ${split}) AND ${maybeSplit})` +
    // The other hours of a trace that starts in the range are later ones. One
    // that started before it, or before a delete, is not for here.
    ' UNION ALL SELECT project_id, trace_id, anyLast(organization_id), argMin(service_name, seq), argMax(root_service_name, root_seq),' +
    ' argMax(root_operation_name, root_seq), min(start_time) AS s, max(end_time), sum(span_count), max(error)' +
    ` FROM ${HOURLY} WHERE ${project} AND hour IN (SELECT hour FROM ${HOURLY_SPLIT} WHERE ${project} AND hour >= {p_from_hour:Int32} AND ${maybeSplit}) AND ${maybeSplit}` +
    ` GROUP BY project_id, trace_id HAVING ${startedIn('s')} AND (project_id, trace_id) NOT IN` +
    ` (SELECT project_id, trace_id ${split} AND (first_hour < {p_from_hour:Int32} OR first_hour < {p_floor:Int64}))` +
    // Started before the delete: which of its partials are left depends on what
    // was merged at that moment, and only `traces` knows. Few, so by key.
    ` UNION ALL SELECT ${names.join(', ')} FROM traces FINAL WHERE ${project} AND ${startedIn('start_time')} AND (project_id, trace_id) IN` +
    ` (SELECT project_id, trace_id ${split} AND first_hour < {p_floor:Int64})))`
  );
}

/**
 * The same rows for a range of minutes, right without the split table: the
 * hours of the few traces in it are looked up by key, and those with several
 * come from `traces`. Costs what the range holds.
 */
export function tracesOfWindowSql(range: { from: Date; to: Date }, queryParams: Record<string, unknown>): string {
  queryParams.p_from_hour = traceHour(range.from.getTime());
  queryParams.p_to_hour = traceHour(range.to.getTime());
  const project = 'project_id IN {p_pids:Array(String)}';
  const started = 'start_time >= {p_from:DateTime64(3)} AND start_time <= {p_to:DateTime64(3)}';
  const inWindow = `${project} AND hour >= {p_from_hour:Int32} AND hour <= {p_to_hour:Int32} AND ${started}`;
  const split =
    `SELECT key_hash FROM ${HOURLY_KEYS} WHERE key_hash IN (SELECT ${HASH_SQL} FROM ${HOURLY} WHERE ${inWindow})` +
    ' GROUP BY key_hash HAVING uniqExact(hour) > 1 OR min(hour) < {p_from_hour:Int32}' +
    // The nightly retention removes the keys of the hours it reached; the split rows still know such a trace started earlier.
    ` UNION ALL SELECT ${HASH_SQL} FROM ${HOURLY_SPLIT} WHERE ${project} AND hour >= {p_from_hour:Int32} AND hour <= {p_to_hour:Int32} AND first_hour < {p_from_hour:Int32}`;
  return (
    `(SELECT ${SUMMARY.map((n) => `t_${n} AS ${n}`).join(', ')}, ${DURATION_SQL} FROM (` +
    `SELECT ${SUMMARY.map((n) => `${n} AS t_${n}`).join(', ')}, 1 AS t_src FROM ${HOURLY} FINAL WHERE ${inWindow} AND ${HASH_SQL} NOT IN (${split})` +
    ` UNION ALL SELECT ${SUMMARY.join(', ')}, 0 FROM traces FINAL WHERE ${project} AND ${started} AND (project_id, trace_id) IN` +
    ` (SELECT project_id, trace_id FROM ${HOURLY} WHERE ${inWindow} AND ${HASH_SQL} IN (${split})))` +
    // A trace that became split a moment ago may come from both halves: the one from `traces` is right.
    ' ORDER BY t_src LIMIT 1 BY project_id, trace_id)'
  );
}
