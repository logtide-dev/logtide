// ============================================================================
// ClickHouse: hourly span totals, for the span analytics of long ranges
// ============================================================================
// The totals are an aggregate projection of `spans`: per project, hour and
// span attribute that the analytics group or filter by, the number of spans,
// their weights and their durations. ClickHouse keeps a projection inside each
// part, written, merged, deleted from and dropped together with its spans, so
// the totals always say what the spans say: late spans, retention, purges,
// failed inserts and crashes need no care here. A part that has no totals yet
// (written before the upgrade) is read from its spans, by ClickHouse itself
// and within the same query. The only work left is to build the totals of the
// old parts, which SpanTotals.refresh() does a partition at a time.
//
// ClickHouse uses the projection only when a query is written in its terms,
// hence the expressions shared by the projection and by spanTotalsSql.

import { LATENCY_HISTOGRAM_BOUNDS_MS } from '../../core/constants.js';
import { SPAN_TOTALS_MIN_RANGE_MS } from '../../core/duration-quantum.js';
import type { NativeQuery } from '../../core/query-translator.js';
import { toDateTime64 } from './query-translator.js';
import { repartitionPending, type RepartitionRunner } from './repartition.js';

export const SPAN_TOTALS_PROJECTION = 'proj_span_totals';

const HOUR_MS = 3_600_000;

/** Hours since the epoch, whatever the server time zone. Truncates, so hour 0 also holds the last hour of 1969: it is never read. */
const HOUR_SQL = `intDiv(toUnixTimestamp64Milli(time), ${HOUR_MS})`;
/** Spans without a parent: the entry spans of a scope that has none of the entry kinds. */
export const ROOT_SPAN_SQL = "ifNull(parent_span_id, '') = ''";
// ClickHouse names the files of a projection after its expressions, and a file
// name ends at 255 bytes: a longer one fails every insert large enough for a
// wide part. Hence one short function for the latency bucket.
/** Shortest duration of every latency bucket: the bounds are the longest of theirs. */
const BUCKET_STARTS_SQL = `[${[0, ...LATENCY_HISTOGRAM_BOUNDS_MS.map((b) => b + 1)].join(', ')}]`;
const BUCKET_START_SQL = `roundDown(duration_ms, ${BUCKET_STARTS_SQL})`;
/** quantumWidth of duration-quantum.ts. */
const widthSql = (ms: string): string => `greatest(intDiv(roundToExp2(${ms}), 32), 1)`;
/** durationQuantum of duration-quantum.ts. */
const QUANTUM_SQL = `duration_ms - duration_ms % ${widthSql('duration_ms')}`;

const KEYS = ['project_id', HOUR_SQL, 'service_name', 'operation_name', 'kind', 'status_code', ROOT_SPAN_SQL, BUCKET_START_SQL, QUANTUM_SQL];
const MEASURES = ['count()', 'sum(sample_weight)', 'sum(sample_weight * duration_ms)', 'max(sample_weight)'];
const SELECT_SQL = `(SELECT ${[...KEYS, ...MEASURES].join(', ')} GROUP BY ${KEYS.join(', ')})`;

/** The projection as declared in CREATE TABLE. */
export const SPAN_TOTALS_DDL = `PROJECTION ${SPAN_TOTALS_PROJECTION} ${SELECT_SQL}`;

/** Declares the projection on an existing table: instant, and from then on every new part has the totals. */
export const addSpanTotalsSql = (table: string): string =>
  `ALTER TABLE ${table} ADD PROJECTION IF NOT EXISTS ${SPAN_TOTALS_PROJECTION} ${SELECT_SQL}`;

// ----------------------------------------------------------------------------
// Reads
// ----------------------------------------------------------------------------

export interface TotalsRange {
  /** A missing end is open. */
  from?: Date;
  to?: Date;
  fromExclusive?: boolean;
  toExclusive?: boolean;
}

/**
 * The earliest hour read from the totals, the second day of 1970. Hour 0 is
 * not exact (HOUR_SQL), and ClickHouse 24.1 does not use the projection for a
 * condition on hour 1, a number that occurs in its expressions.
 */
const FIRST_HOUR = 24;

/** The whole hours [first, end) inside a range, as hours since the epoch; an open end is null. */
export interface WholeHours {
  first: number;
  end: number | null;
}

/**
 * The whole hours of a range that is long enough for the totals, or null when
 * it is to be read from the spans: a short range, or buckets that cut hours.
 */
export function totalsHours(range: TotalsRange, bucketSeconds?: number): WholeHours | null {
  if (bucketSeconds !== undefined && bucketSeconds % 3600 !== 0) return null;
  if (range.from && range.to && range.to.getTime() - range.from.getTime() <= SPAN_TOTALS_MIN_RANGE_MS) return null;
  // Times are whole milliseconds, so the last one of an hour completes it.
  const first = Math.max(FIRST_HOUR, Math.ceil(((range.from?.getTime() ?? 0) + (range.fromExclusive ? 1 : 0)) / HOUR_MS));
  const end = range.to ? Math.floor((range.to.getTime() + (range.toExclusive ? 0 : 1)) / HOUR_MS) : null;
  return end !== null && end <= first ? null : { first, end };
}

/**
 * Spans of the projects in the range from which the totals are read. Below,
 * the spans themselves answer in about a second, with the percentiles they
 * always had, and the totals of so few spans are not read faster.
 */
export const SPAN_TOTALS_MIN_SPANS = 20_000_000;

/**
 * Whether reading the totals is cheaper than reading the spans: enough spans
 * in the range, by the primary index, and the totals built for most of it.
 * Either way the answer is the same, so this may be roughly right.
 */
export function totalsWorthSql(range: TotalsRange, projectIds: string[], minSpans: number): NativeQuery {
  const queryParams: Record<string, unknown> = { pids: projectIds, min: minSpans, projection: SPAN_TOTALS_PROJECTION };
  const time = ['1'];
  const parts = ["database = currentDatabase() AND table = 'spans' AND active"];
  if (range.from) {
    queryParams.from = toDateTime64(range.from);
    time.push('time >= {from:DateTime64(3)}');
    parts.push('max_time >= toDateTime({from:DateTime64(3)})');
  }
  if (range.to) {
    queryParams.to = toDateTime64(range.to);
    time.push('time <= {to:DateTime64(3)}');
    parts.push('min_time <= toDateTime({to:DateTime64(3)})');
  }
  return {
    query:
      `SELECT (SELECT sum(rows) FROM (EXPLAIN ESTIMATE SELECT count() FROM spans WHERE project_id IN {pids:Array(String)} AND ${time.join(' AND ')})) >= {min:UInt64}` +
      ` AND (SELECT sumIf(rows, name IN (SELECT parent_name FROM system.projection_parts` +
      ` WHERE database = currentDatabase() AND table = 'spans' AND active AND name = {projection:String})) * 2 >= sum(rows)` +
      ` FROM system.parts WHERE ${parts.join(' AND ')}) AS worth`,
    parameters: [queryParams],
  };
}

/** The span aggregates over the rows of spanTotalsSql. */
export const TOTALS_CH = {
  stored: 'sum(t_n)',
  count: 'sum(t_w)',
  errors: "sumIf(t_w, status_code = 'ERROR')",
  sumMs: 'sum(t_wd)',
  avgMs: 'sum(t_wd) / sum(t_w)',
  estimated: 'max(t_mw) > 1',
} as const;

/** Time buckets over the totals: so many whole hours since the epoch, or the calendar days of the server time zone. */
export type TotalsBuckets = number | 'day';

/** First hour of the bucket. A bucket of one hour is the hour itself: see FIRST_HOUR on the number 1. */
const bucketHourSql = (size: TotalsBuckets): string => {
  if (size === 'day') return `intDiv(toUnixTimestamp(toStartOfDay(toDateTime(${HOUR_SQL} * 3600))), 3600)`;
  return size === 1 ? HOUR_SQL : `${HOUR_SQL} - ${HOUR_SQL} % {p_bh:Int64}`;
};

/** What spanTotalsSql can return besides its dimensions and the buckets (t_h). */
const COLUMNS = { bucket: `indexOf(${BUCKET_STARTS_SQL}, ${BUCKET_START_SQL}) - 1 AS t_lb`, quantum: `${QUANTUM_SQL} AS t_q` } as const;
export type TotalsColumn = keyof typeof COLUMNS;

/**
 * The spans of a range as totals, a subquery: the whole hours in the terms of
 * the projection, and the partial hours at the ends from the spans. Rows hold
 * the `dims` (columns, or `<expression> AS <alias>`), status_code, t_h (the
 * first hour of the time bucket, with `buckets`), the
 * `columns` asked for, and t_n, t_w, t_wd, t_mw (stored spans, weights, weighted
 * durations, largest weight; named so that no alias of a read hides them). `conditions` are the filters other
 * than time; they may use the keys of the totals only.
 */
export function spanTotalsSql(
  range: TotalsRange,
  hours: WholeHours,
  read: { dims: string[]; columns: TotalsColumn[]; conditions: string[]; buckets?: TotalsBuckets },
  queryParams: Record<string, unknown>,
): string {
  const select = [...new Set([...read.dims, 'status_code']), ...read.columns.map((c) => COLUMNS[c])];
  if (read.buckets !== undefined) select.push(`${bucketHourSql(read.buckets)} AS t_h`);
  if (typeof read.buckets === 'number') queryParams.p_bh = read.buckets;
  const names = select.map((s) => s.split(' AS ').pop());
  const rows = (time: string): string =>
    `SELECT ${select.join(', ')}, count() AS t_n, sum(sample_weight) AS t_w, sum(sample_weight * duration_ms) AS t_wd, max(sample_weight) AS t_mw` +
    ` FROM spans WHERE ${[...read.conditions, time].join(' AND ')} GROUP BY ${names.join(', ')}`;

  // As a number: ClickHouse reads a DateTime64 parameter of four digits as a year.
  const hourStart = (hour: string): string => `fromUnixTimestamp64Milli({${hour}:Int64} * ${HOUR_MS})`;
  queryParams.p_h0 = hours.first;
  const whole = [`${HOUR_SQL} >= {p_h0:Int64}`];
  const before = [`time < ${hourStart('p_h0')}`];
  if (range.from) {
    queryParams.p_from = toDateTime64(range.from);
    before.push(`time ${range.fromExclusive ? '>' : '>='} {p_from:DateTime64(3)}`);
  }
  const edges = [`(${before.join(' AND ')})`];
  if (range.to && hours.end !== null) {
    queryParams.p_h1 = hours.end;
    queryParams.p_to = toDateTime64(range.to);
    whole.push(`${HOUR_SQL} < {p_h1:Int64}`);
    edges.push(`(time >= ${hourStart('p_h1')} AND time ${range.toExclusive ? '<' : '<='} {p_to:DateTime64(3)})`);
  }
  return `(${rows(whole.join(' AND '))} UNION ALL ${rows(`(${edges.join(' OR ')})`)})`;
}

/** Start of the bucket in epoch milliseconds. */
export const TOTALS_BUCKET_MS_SQL = `t_h * ${HOUR_MS} AS bucket_ms`;
/** Start of the bucket as DateTime, for the calendar buckets. */
export const TOTALS_HOUR_TIME_SQL = 'toDateTime(t_h * 3600)';

/**
 * Percentiles over the stored spans as quantilesOfQuanta gives them: linear
 * interpolation between the neighbours of rank `p * (n - 1)`, every span at
 * the midpoint of its quantum. An array, in the order of `ps`.
 */
export function totalsQuantilesSql(ps: readonly number[]): string {
  // Quanta may repeat (a row per status and hour): neighbours after the sort, so they add up by themselves.
  const quanta = 'arraySort(groupArray((t_q, t_n)))';
  const at = (rank: string): string => {
    const q = `arrayElement(${quanta}.1, arrayFirstIndex(c -> c > ${rank}, arrayCumSum(${quanta}.2)))`;
    return `(${q} + (${widthSql(q)} - 1) / 2)`;
  };
  return `[${ps.map((p) => {
    const rank = `(${p} * (sum(t_n) - 1))`;
    const low = at(`floor(${rank})`);
    return `${low} + (${at(`ceil(${rank})`)} - ${low}) * (${rank} - floor(${rank}))`;
  }).join(', ')}]`;
}

// ----------------------------------------------------------------------------
// Building the totals of old parts
// ----------------------------------------------------------------------------

/** Pause after a partition could not be built, doubled each time. */
const RETRY_MS = 10 * 60_000;
const MAX_RETRY_MS = 24 * 60 * 60_000;
/** Free disk space a build needs, as a multiple of the largest part: ClickHouse reserves the size of the part. */
const FREE_SPACE_FACTOR = 2;

const errorText = (err: unknown) => String((err as Error)?.message ?? err);

/** Builds the totals of the parts of `spans` that have none. */
export class SpanTotals {
  private readonly retry = new Map<string, { failures: number; notBefore: number }>();
  private readonly log: (message: string) => void;

  constructor(private readonly run: RepartitionRunner, log?: (message: string) => void) {
    this.log = log ?? ((m) => console.warn(`[ClickHouse] ${m}`));
  }

  /**
   * Starts to build one partition, the newest without totals, when no other
   * mutation of `spans` is pending. False while there is more to do. A build
   * that fails is cancelled: it would hold up the deletes queued behind it.
   */
  async refresh(now = Date.now()): Promise<boolean> {
    const [table] = await this.run.rows<{ ddl: string }>(
      "SELECT create_table_query AS ddl FROM system.tables WHERE database = currentDatabase() AND name = 'spans'",
    );
    if (!table || (await repartitionPending(this.run, 'spans'))) return true; // the new table is written with totals
    if (!table.ddl.includes(SPAN_TOTALS_PROJECTION)) await this.run.command(addSpanTotalsSql('spans'));

    const pending = await this.run.rows<{ id: string; command: string; reason: string }>(
      `SELECT mutation_id AS id, command, latest_fail_reason AS reason FROM system.mutations
       WHERE database = currentDatabase() AND table = 'spans' AND NOT is_done`,
    );
    const builds = pending.filter((m) => m.command.includes(`MATERIALIZE PROJECTION ${SPAN_TOTALS_PROJECTION}`));
    for (const build of builds.filter((m) => m.reason !== '')) {
      await this.run.command(
        "KILL MUTATION WHERE database = currentDatabase() AND table = 'spans' AND mutation_id = {id:String}", { id: build.id },
      );
      const partition = /PARTITION ID '([^']+)'/.exec(build.command)?.[1];
      if (partition) this.postpone(partition, now, build.reason);
    }
    if (pending.length > 0) return builds.length === 0; // a delete takes its time: look again in a minute

    const missing = await this.run.rows<{ pid: string; largest: string; free: string }>(
      `SELECT partition_id AS pid, max(bytes_on_disk) AS largest, (SELECT min(free_space) FROM system.disks) AS free
       FROM system.parts WHERE database = currentDatabase() AND table = 'spans' AND active AND rows > 0
         AND name NOT IN (SELECT parent_name FROM system.projection_parts
           WHERE database = currentDatabase() AND table = 'spans' AND active AND name = {projection:String})
       GROUP BY pid ORDER BY max(max_time) DESC`, { projection: SPAN_TOTALS_PROJECTION },
    );
    const next = missing.find((p) => /^[A-Za-z0-9_-]+$/.test(p.pid) && now >= (this.retry.get(p.pid)?.notBefore ?? 0));
    if (!next) return true;
    if (Number(next.free) < Number(next.largest) * FREE_SPACE_FACTOR) {
      this.postpone(next.pid, now, 'too little free disk space');
      return false;
    }
    try {
      await this.run.command(`ALTER TABLE spans MATERIALIZE PROJECTION ${SPAN_TOTALS_PROJECTION} IN PARTITION ID '${next.pid}'`);
    } catch (err) {
      this.postpone(next.pid, now, errorText(err));
    }
    return false;
  }

  private postpone(partition: string, now: number, reason: string): void {
    const failures = (this.retry.get(partition)?.failures ?? 0) + 1;
    this.retry.set(partition, { failures, notBefore: now + Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** (failures - 1)) });
    this.log(`The hourly span totals of partition ${partition} could not be built; its spans are read instead, and it is tried again later: ${reason}`);
  }
}
