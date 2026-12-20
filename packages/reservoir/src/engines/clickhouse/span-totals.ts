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
import { bareCommand, repartitionPending, SPAN_HOUR_SQL as HOUR_SQL, type RepartitionRunner } from './repartition.js';

export const SPAN_TOTALS_PROJECTION = 'proj_span_totals';

const HOUR_MS = 3_600_000;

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
 * Rows a read must save before the totals are used: below, the spans answer
 * in a fraction of a second, with the percentiles they always had.
 */
export const SPAN_TOTALS_MIN_ROWS = 5_000_000;
/**
 * What a row of the totals costs to read, in rows of spans: it carries the
 * states of four aggregates, and the percentiles are sorted from it. Measured
 * on 91M spans (ch-report.md): with 2, and the totals chosen only at half the
 * cost of the spans, every chosen read was faster and none of the slower ones
 * was chosen.
 */
const TOTALS_ROW_COST = 2;
/** Rows in a granule of either; plans count granules. */
const GRANULE_ROWS = 8192;

/**
 * The two plans the choice between totals and spans weighs, for one range of
 * some projects: the read of the spans, and the read of the totals (whole
 * hours from the projection, the cut hours at the ends from the spans, which
 * cost their whole day in a table still sorted by trace, see SPANS_SORTING_KEY).
 */
export function totalsPlansSql(range: TotalsRange, hours: WholeHours, projectIds: string[]): { spans: NativeQuery; totals: NativeQuery } {
  const plan = (select: string, queryParams: Record<string, unknown>): NativeQuery =>
    ({ query: `EXPLAIN json = 1, indexes = 1 ${select}`, parameters: [queryParams] });
  const spansParams: Record<string, unknown> = { p_pids: projectIds };
  const time = ['project_id IN {p_pids:Array(String)}'];
  if (range.from) {
    spansParams.p_from = toDateTime64(range.from);
    time.push(`time ${range.fromExclusive ? '>' : '>='} {p_from:DateTime64(3)}`);
  }
  if (range.to) {
    spansParams.p_to = toDateTime64(range.to);
    time.push(`time ${range.toExclusive ? '<' : '<='} {p_to:DateTime64(3)}`);
  }
  const totalsParams: Record<string, unknown> = { p_pids: projectIds };
  const totals = spanTotalsSql(range, hours, { dims: ['service_name'], columns: ['quantum'], conditions: ['project_id IN {p_pids:Array(String)}'] }, totalsParams);
  return {
    spans: plan(`SELECT count() FROM spans WHERE ${time.join(' AND ')}`, spansParams),
    totals: plan(`SELECT count() FROM ${totals}`, totalsParams),
  };
}

interface PlanNode { 'Node Type'?: string; Description?: string; Plans?: PlanNode[]; Indexes?: Array<{ 'Selected Granules'?: number }> }

/** Rows a plan reads (EXPLAIN json), as granules: from the projection and from the parts. */
export function plannedRows(plan: string): { projection: number; parts: number } {
  const out = { projection: 0, parts: 0 };
  const walk = (node: PlanNode): void => {
    if (node['Node Type'] === 'ReadFromMergeTree') {
      const selected = (node.Indexes ?? []).map((i) => i['Selected Granules']).filter((n): n is number => typeof n === 'number');
      const rows = (selected.length > 0 ? Math.min(...selected) : 0) * GRANULE_ROWS;
      if (node.Description === SPAN_TOTALS_PROJECTION) out.projection += rows;
      else out.parts += rows;
    }
    for (const child of node.Plans ?? []) walk(child);
  };
  for (const root of JSON.parse(plan) as Array<{ Plan: PlanNode }>) walk(root.Plan);
  return out;
}

/** Whether the totals save real work: enough rows of spans, and the plan of the totals at most half of theirs. */
export function totalsWin(spans: { parts: number }, totals: { projection: number; parts: number }, minRows: number): boolean {
  return spans.parts >= minRows && totals.parts + TOTALS_ROW_COST * totals.projection <= spans.parts / 2;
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
/** How long a delete may keep failing before it runs again without the totals of its partition. */
const DELETE_PATIENCE_S = 5 * 60;
/** How often the same failing delete is queued again before it is left alone. */
const MAX_REPLACEMENTS = 3;
/** Free disk space a build needs, as a multiple of the largest part: ClickHouse reserves the size of the part. */
const FREE_SPACE_FACTOR = 2;

const errorText = (err: unknown) => String((err as Error)?.message ?? err);

/** Builds the totals of the parts of `spans` that have none. */
export class SpanTotals {
  private readonly retry = new Map<string, { failures: number; notBefore: number }>();
  /** Deletes queued again by unblockDeletes(), and those it gave up on. */
  private readonly replaced = new Map<string, number>();
  private readonly leftAlone = new Set<string>();
  private readonly log: (message: string) => void;

  /** `patienceS`: how long a delete may fail before unblockDeletes() replaces it (test seam). */
  constructor(private readonly run: RepartitionRunner, log?: (message: string) => void, private readonly patienceS = DELETE_PATIENCE_S) {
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

    await this.unblockDeletes(this.patienceS, now);
    const pending = (await this.run.rows<{ id: string; command: string; reason: string }>(
      `SELECT mutation_id AS id, command, latest_fail_reason AS reason FROM system.mutations
       WHERE database = currentDatabase() AND table = 'spans' AND NOT is_done`,
    )).map((m) => ({ ...m, command: bareCommand(m.command) }));
    const builds = pending.filter((m) => m.command.startsWith(`MATERIALIZE PROJECTION ${SPAN_TOTALS_PROJECTION}`));
    // A build that fails is cancelled at once, before it holds up the deletes behind it.
    for (const build of builds.filter((m) => m.reason !== '')) {
      await this.unblock(build, [], now).catch((err) => this.log(`Could not cancel a failing build of the hourly span totals (${build.id}): ${errorText(err)}`));
    }
    if (pending.length > 0) return builds.length === 0; // a delete takes its time: look again in a minute

    const missing = await this.run.rows<{ pid: string; largest: string; free: string }>(
      `SELECT partition_id AS pid, max(bytes_on_disk) AS largest,
         (SELECT min(free_space) FROM system.disks WHERE name IN (SELECT DISTINCT disk_name FROM system.parts
           WHERE database = currentDatabase() AND table = 'spans' AND active)) AS free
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

  /**
   * A delete that keeps failing holds up every later mutation of `spans`, so
   * retention and purges too. Rebuilding the totals of a part is what makes a
   * delete heavier (about 400 MB, several times the CPU), so where the table
   * has the totals, every refresh and every span delete looks at the
   * mutations that have failed for longer than `patienceS` (the only record
   * there is, `system.mutations`):
   * - a failing delete is queued again behind a removal of the totals of its
   *   partition, and only then cancelled, so that no crash leaves its spans
   *   without a delete; after MAX_REPLACEMENTS it is left alone and reported,
   *   since the totals are evidently not why it fails;
   * - a failing build or removal of the totals is cancelled;
   * - anything else is reported.
   * A removal of the totals is queued only when none is pending for that
   * partition and no healthy mutation is pending: it is a metadata change,
   * which holds the table's metadata lock while it waits. Without the totals
   * on the table this does nothing. Errors are reported, never thrown.
   */
  async unblockDeletes(patienceS = this.patienceS, now = Date.now()): Promise<void> {
    let failing: Array<{ id: string; command: string; reason: string }>;
    let pending: Array<{ command: string; reason: string }>;
    try {
      const [table] = await this.run.rows<{ ddl: string }>(
        "SELECT create_table_query AS ddl FROM system.tables WHERE database = currentDatabase() AND name = 'spans'",
      );
      if (!table?.ddl.includes(SPAN_TOTALS_PROJECTION)) return;
      const all = (await this.run.rows<{ id: string; command: string; reason: string; old: number | string }>(
        `SELECT mutation_id AS id, command, latest_fail_reason AS reason, create_time <= now() - toIntervalSecond({patience:UInt32}) AS old
         FROM system.mutations WHERE database = currentDatabase() AND table = 'spans' AND NOT is_done ORDER BY create_time, mutation_id`,
        { patience: patienceS },
      )).map((m) => ({ ...m, command: bareCommand(m.command) }));
      pending = all;
      failing = all.filter((m) => m.reason !== '' && Number(m.old) === 1);
    } catch (err) {
      this.log(`Could not look at the mutations of spans: ${errorText(err)}`);
      return;
    }
    for (const m of failing) {
      try {
        await this.unblock(m, pending, now);
      } catch (err) {
        this.log(`A mutation of spans keeps failing and could not be replaced (${m.id}): ${errorText(err)}`);
      }
    }
  }

  private async unblock(m: { id: string; command: string; reason: string }, pending: Array<{ command: string; reason: string }>, now: number): Promise<void> {
    const kill = () => this.run.command(
      "KILL MUTATION WHERE database = currentDatabase() AND table = 'spans' AND mutation_id = {id:String}", { id: m.id },
    );
    const partition = /PARTITION ID '([A-Za-z0-9_-]+)'/.exec(m.command)?.[1];
    if (m.command.startsWith(`MATERIALIZE PROJECTION ${SPAN_TOTALS_PROJECTION}`) || m.command.startsWith(`CLEAR PROJECTION ${SPAN_TOTALS_PROJECTION}`)) {
      await kill();
      if (partition && m.command.startsWith('MATERIALIZE')) this.postpone(partition, now, m.reason);
      return;
    }
    if (!m.command.startsWith('DELETE ')) {
      this.log(`A mutation of spans keeps failing and holds up the deletes behind it (${m.id}): ${m.reason}`);
      return;
    }
    const replaced = this.replaced.get(m.command) ?? 0;
    if (replaced >= MAX_REPLACEMENTS) {
      if (!this.leftAlone.has(m.command)) {
        this.leftAlone.add(m.command);
        this.log(`A delete of spans keeps failing although it ran without the hourly totals, and holds up the deletes behind it; it is left as it is (${m.id}), see its latest_fail_reason in system.mutations: ${m.reason}`);
      }
      return;
    }
    const clearSql = partition ? `CLEAR PROJECTION ${SPAN_TOTALS_PROJECTION} IN PARTITION ID '${partition}'` : null;
    const healthy = pending.some((p) => p.reason === '');
    if (clearSql && !healthy && !pending.some((p) => p.command === clearSql)) {
      // Waits for the mutations ahead of it, the failing one first: queued, not awaited. It may fail; the delete does not depend on it.
      const queued = new AbortController();
      const clear = this.run.command(`ALTER TABLE spans ${clearSql}`, {}, queued.signal);
      clear.catch(() => undefined);
      for (let i = 0; i < 20; i++) {
        const [row] = await this.run.rows<{ n: string | number }>(
          `SELECT count() AS n FROM system.mutations WHERE database = currentDatabase() AND table = 'spans' AND NOT is_done AND command IN ({command:String}, concat('(', {command:String}, ')'))`,
          { command: clearSql },
        );
        if (Number(row?.n) > 0) break;
        await new Promise((resolve) => { setTimeout(resolve, 100); });
      }
      queued.abort();
      pending.push({ command: clearSql, reason: '' }); // one per partition, also for the next failing delete of this round
    }
    if (partition) this.retry.set(partition, { failures: 1, notBefore: now + RETRY_MS }); // built again later, not in front of the next delete
    await this.run.command(`ALTER TABLE spans ${m.command}`);
    this.replaced.set(m.command, replaced + 1);
    await kill();
    this.log(`A delete of spans kept failing (${m.reason}); it is queued again${partition ? ` without the hourly totals of partition ${partition}` : ''}`);
  }

  private postpone(partition: string, now: number, reason: string): void {
    const failures = (this.retry.get(partition)?.failures ?? 0) + 1;
    this.retry.set(partition, { failures, notBefore: now + Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** (failures - 1)) });
    this.log(`The hourly span totals of partition ${partition} could not be built; its spans are read instead, and it is tried again later: ${reason}`);
  }
}
