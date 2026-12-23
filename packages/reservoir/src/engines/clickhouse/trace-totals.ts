// ============================================================================
// ClickHouse: totals of the traces by project and start hour
// ============================================================================
// A range of 30 days holds every trace of a project, so even by hour its list,
// stats, volume and facets merge and count all of them. traces_hourly_totals
// keeps what they need of each closed hour in one row. A read adds those rows
// up, and counts only the traces that start in the other hours of its range.
//
// When the row of an hour is right:
//   - Whatever may change the hour touches it: a row with a random number in
//     traces_hourly_touched. The sum of those, with the id of the build, is the
//     token of the hour. A total carries the token it was counted under, and
//     counts for nothing once the token is another one. No clock is compared.
//   - What arrives is touched by settle(), which every read waits for. So a read
//     never uses a total that lacks a trace stored before the read.
//   - settle() may see the key of a trace a moment before its summary is stored.
//     It looks again until that is long past (graceMs), and an hour is only
//     counted when nothing has touched it for quietMs.
//   - An hour without a row and without a touch is empty if the build has
//     counted it (step totals in the state table), and unknown otherwise.
//   - A delete touches the hours that a trace cut by it may move to. Counting
//     stops while one is pending on `traces`, and what was counted across the
//     start or end of one does not count.
// Totals are counted from the tables by hour, never from each other, and only
// for the hours that usable() of traces-by-hour.ts lets a range read by hour.

import { randomUUID } from 'node:crypto';
import type { NativeQuery } from '../../core/query-translator.js';
import type { TraceFacetParams, TraceQueryParams, TraceVolumeParams } from '../../core/types.js';
import { buildTraceConditions, traceConditionParts, traceFacetsOneReadSql, traceOrderSql } from './apm-queries.js';
import { toDateTime64 } from './query-translator.js';
import type { RepartitionRunner } from './repartition.js';
import {
  ADD_END_INDEX, buildTotalsSql, HOUR_MS, HOUR_SQL, HOURLY, HOURLY_STATE, HOURLY_TOTALS, HOURLY_TOUCHED, inHoursSql, LONGEST_TOTALLED_MS, MAX_DETAILS, TABLES, TOUCH_HOURS_SQL, traceHour,
  tracesOfRangeSql, type HourSpan,
} from './traces-by-hour-sql.js';

/** Sums over the traces that start in one hour. */
export interface HourSums { traces: number; errors: number; spans: number; durationSum: number; durationMax: number }

/** Which hours of a range the totals answer. */
export interface TotalsPlan {
  floor: number;
  /** The hours that totals answer, those without a trace included. */
  hours: Map<number, HourSums>;
  /** The rest of the range, ascending. */
  raw: HourSpan[];
  /** The rows behind `hours`. */
  ids: string[];
  /** The token each project and hour behind `hours` had, by `${hour}|${project}`; `base` when untouched. */
  tokens: Map<string, string>;
  base: string;
  projectIds: string[];
  /** Whether the reads used the details: then every row behind `ids` must still be there. */
  details: boolean;
}

/** Columns for the check after a read (TracesByHour.usable), and whether it passed. */
export interface AfterCheck { columns: string; params: Record<string, unknown>; passed: (row: Record<string, unknown>) => boolean }
type Run = (native: NativeQuery, op: string) => Promise<Record<string, unknown>[]>;

/** Whether the totals know every filter of the read. */
export function totalsCanAnswer(params: TraceQueryParams): boolean {
  return (
    params.projectId !== undefined && !params.organizationId && params.minDurationMs === undefined && params.maxDurationMs === undefined &&
    !params.durationComparisons?.length && !params.spanCountComparisons?.length && params.operation === undefined && !params.spanServiceName?.length && !params.attributeFilters?.length
  );
}

/** Whether the read needs the totals by service, root and error. */
export const needsDetails = (params: TraceQueryParams): boolean => Object.values(traceConditionParts(params, {}).own).some((own) => own.length > 0);

// ----------------------------------------------------------------------------
// Reads
// ----------------------------------------------------------------------------

/** The groups of the plan's totals, as rows with the columns the own filters of traceConditionParts name. */
function detailRowsSql(plan: TotalsPlan, queryParams: Record<string, unknown>): string {
  const hours = [...plan.hours.keys()];
  queryParams.p_ids = plan.ids;
  queryParams.p_first = Math.min(...hours);
  queryParams.p_last = Math.max(...hours);
  return (
    'SELECT hour, d.error AS error, d.service_name AS service_name, d.root_service_name AS root_service_name, d.root_operation_name AS root_operation_name,' +
    ' d.traces AS n, d.spans AS s, d.duration_sum AS ms, d.duration_max AS ms_max' +
    ` FROM ${HOURLY_TOTALS} ARRAY JOIN details AS d WHERE project_id IN {p_pids:Array(String)}` +
    ' AND hour >= {p_first:Int32} AND hour <= {p_last:Int32} AND toString(id) IN {p_ids:Array(String)}'
  );
}

/** The sums of every hour of the range that has a matching trace. */
async function sumsByHour(params: TraceQueryParams, plan: TotalsPlan, run: Run): Promise<Map<number, HourSums>> {
  const out = new Map<number, HourSums>();
  const add = (rows: Record<string, unknown>[]) => {
    for (const r of rows) {
      out.set(Number(r.h), { traces: Number(r.n), errors: Number(r.e), spans: Number(r.s), durationSum: Number(r.ms), durationMax: Number(r.ms_max) });
    }
  };
  const reads: Promise<void>[] = [];
  if (needsDetails(params)) {
    const queryParams: Record<string, unknown> = {};
    const { services, operations, status } = traceConditionParts(params, queryParams).own;
    if (plan.ids.length > 0) {
      reads.push(run({
        query:
          'SELECT hour AS h, sum(t.n) AS n, sumIf(t.n, t.error = 1) AS e, sum(t.s) AS s, sum(t.ms) AS ms, max(t.ms_max) AS ms_max' +
          ` FROM (SELECT * FROM (${detailRowsSql(plan, queryParams)}) WHERE ${[...services, ...operations, ...status].join(' AND ')}) AS t GROUP BY h`,
        parameters: [queryParams],
      }, 'trace-totals').then(add));
    }
  } else {
    for (const [hour, sums] of plan.hours) if (sums.traces > 0) out.set(hour, sums);
  }
  if (plan.raw.length > 0) {
    const queryParams: Record<string, unknown> = {};
    const where = buildTraceConditions(params, queryParams).join(' AND ');
    reads.push(run({
      query:
        `SELECT ${HOUR_SQL} AS h, count() AS n, countIf(error = 1) AS e, sum(span_count) AS s, sum(duration_ms) AS ms, max(duration_ms) AS ms_max` +
        ` FROM ${tracesOfRangeSql(params, true, queryParams, plan.floor, plan.raw)} WHERE ${where} GROUP BY h`,
      parameters: [queryParams],
    }, 'trace-hours').then(add));
  }
  await Promise.all(reads);
  return out;
}

const sum = (rows: Iterable<HourSums>, of: (row: HourSums) => number): number => [...rows].reduce((total, row) => total + of(row), 0);

/** The row of traceStatsSql. */
export async function statsByTotals(params: TraceQueryParams, plan: TotalsPlan, run: Run): Promise<Record<string, unknown>[]> {
  const rows = [...(await sumsByHour(params, plan, run)).values()];
  const total = sum(rows, (r) => r.traces);
  return [{
    total, errors: sum(rows, (r) => r.errors), spans: sum(rows, (r) => r.spans),
    avg_ms: total > 0 ? sum(rows, (r) => r.durationSum) / total : 0, max_ms: rows.reduce((max, r) => Math.max(max, r.durationMax), 0),
  }];
}

/** Whether every bucket is made of whole hours. */
export const bucketsOfHours = (bucketSeconds: number): boolean => (bucketSeconds * 1000) % HOUR_MS === 0;

/** The rows of traceVolumeSql. */
export async function volumeByTotals(params: TraceVolumeParams, plan: TotalsPlan, run: Run): Promise<Record<string, unknown>[]> {
  const buckets = new Map<number, { n: number; e: number }>();
  for (const [hour, row] of await sumsByHour(params, plan, run)) {
    const start = Math.floor((hour * HOUR_MS) / 1000 / params.bucketSeconds) * params.bucketSeconds;
    const bucket = buckets.get(start) ?? { n: 0, e: 0 };
    buckets.set(start, { n: bucket.n + row.traces, e: bucket.e + row.errors });
  }
  return [...buckets].sort(([a], [b]) => a - b).map(([start, bucket]) => ({ bucket_s: start, ...bucket }));
}

/** The rows of traceFacetsOneReadSql. */
export function facetsByTotals(params: TraceFacetParams, limit: number, plan: TotalsPlan, run: Run): Promise<Record<string, unknown>[]> {
  const columns = 'error, service_name, root_service_name, root_operation_name';
  return run(traceFacetsOneReadSql(params, limit, null, (queryParams, common) => {
    const parts: string[] = [];
    if (plan.ids.length > 0) parts.push(`SELECT ${columns}, n AS stands_for FROM (${detailRowsSql(plan, queryParams)})`);
    if (plan.raw.length > 0 || parts.length === 0) {
      const source = tracesOfRangeSql(params, true, queryParams, plan.floor, plan.raw.length > 0 ? plan.raw : undefined);
      parts.push(
        "SELECT error, toString(service_name) AS service_name, ifNull(root_service_name, '') AS root_service_name," +
        ` ifNull(root_operation_name, '') AS root_operation_name, toUInt64(1) AS stands_for FROM ${source} WHERE ${common}`,
      );
    }
    return `(${parts.join(' UNION ALL ')})`;
  }), 'trace-facets');
}

/**
 * A page in the order of the start time and the total. The sums tell in which
 * hours the page is, so only those are read. Undefined when the page does not
 * have the rows it should: something changed in between.
 */
export async function pageByTotals(
  params: TraceQueryParams, columns: string, limit: number, offset: number, plan: TotalsPlan, run: Run,
): Promise<{ total: number; rows: Record<string, unknown>[] } | undefined> {
  const ascending = String(params.sortOrder ?? '').toLowerCase() === 'asc';
  const hours = [...(await sumsByHour(params, plan, run))].sort(([a], [b]) => (ascending ? a - b : b - a));
  const total = sum(hours.map(([, row]) => row), (r) => r.traces);
  const expected = Math.max(0, Math.min(limit, total - offset));
  if (expected === 0) return { total, rows: [] };
  let before = 0; // traces in the hours that the page is past
  let seen = 0;
  const on: number[] = [];
  for (const [hour, row] of hours) {
    if (seen + row.traces <= offset) before += row.traces;
    else on.push(hour);
    seen += row.traces;
    if (seen >= offset + expected) break;
  }
  const queryParams: Record<string, unknown> = {};
  const where = buildTraceConditions(params, queryParams).join(' AND ');
  const source = tracesOfRangeSql(params, true, queryParams, plan.floor, [[Math.min(...on), Math.max(...on)]]);
  const rows = await run({
    query: `SELECT ${columns} FROM ${source} WHERE ${where} ${traceOrderSql(params)} LIMIT {p_limit:UInt32} OFFSET {p_offset:UInt32}`,
    parameters: [{ ...queryParams, p_limit: limit, p_offset: offset - before }],
  }, 'trace-page');
  return rows.length === expected ? { total, rows } : undefined;
}

// ----------------------------------------------------------------------------
// The tables
// ----------------------------------------------------------------------------

export interface TraceTotalsOptions {
  /** Whole hours a range must have to ask for totals. */
  minHours?: number;
  /** An hour is counted this long after its end. */
  closeMs?: number;
  /** An hour is counted this long after it was last touched. */
  quietMs?: number;
  /** Shortest time between two runs of a process. Also how long one keeps the others away. */
  keepMs?: number;
  /** Pause after a run, as a multiple of what it took: a project that sends late traces all the time must not keep the server busy with recounts. */
  rest?: number;
  /** Hours of the first statement that counts hours for the first time; the next ones adapt to what it takes. */
  firstChunk?: number;
}
const DEFAULTS = { minHours: 2, closeMs: 5 * 60_000, quietMs: 60_000, keepMs: 15_000, rest: 5, firstChunk: 24 };
/** A run starts no further statement after this long. */
const RUN_MS = 10_000;
/** The totals go back this far. Ranges that start earlier count the traces before it. */
const MAX_HOURS = 400 * 24;
/** Spans of hours in one statement: they are bound as parameters. */
const MAX_SPANS = 48;
/** Rows a plan may look at, and ids it may pass on: parameters travel in the URL. */
const MAX_PLAN_ROWS = 50_000;
const MAX_IDS = 3_000;
/** Pairs of project and hour counted again in one statement. */
const MAX_PAIRS = 2_000;
/** How long a project whose count failed is left out of the counts of this process. */
const FAILING_REST_MS = 10 * 60_000;

/** Joins ascending hours into spans. */
function spansOf(hours: number[]): HourSpan[] {
  const out: HourSpan[] = [];
  for (const hour of hours) {
    const last = out[out.length - 1];
    if (last && hour === last[1] + 1) last[1] = hour;
    else out.push([hour, hour]);
  }
  return out;
}

interface Moment { id: string; floors: Map<string, number>; mutation: number; pending: boolean }

/** Counts the hours and tells which of them a read may use. Part of TracesByHour. */
export class TraceTotals {
  private readonly o: Required<TraceTotalsOptions>;
  private present = false;
  private notBefore = 0;
  private chunk: number;
  private seenFloors = new Map<string, number>();
  /** Projects whose count failed, until when they are left out. */
  private failing = new Map<string, number>();
  private indexed = false;

  constructor(private readonly run: RepartitionRunner, private readonly long: RepartitionRunner, options: TraceTotalsOptions = {}) {
    this.o = { ...DEFAULTS, ...options };
    this.chunk = this.o.firstChunk;
  }

  get quietMs(): number {
    return this.o.quietMs;
  }

  /** Whether the tables are there. They are never dropped, so once is enough. */
  async exist(): Promise<boolean> {
    if (!this.present) {
      const rows = await this.long.rows(
        'SELECT name FROM system.tables WHERE database = currentDatabase() AND name IN {names:Array(String)}', { names: [HOURLY_TOTALS, HOURLY_TOUCHED] },
      );
      this.present = rows.length === 2;
    }
    return this.present;
  }

  /** The whole hours of a range, unless they are too few or begin before 1970, where hours are cut differently. */
  private wholeHours({ from, to }: { from: Date; to: Date }): HourSpan | null {
    const span: HourSpan = [Math.ceil(from.getTime() / HOUR_MS), Math.floor((to.getTime() + 1) / HOUR_MS) - 1];
    return traceHour(from.getTime()) >= 1 && span[1] - span[0] + 1 >= this.o.minHours ? span : null;
  }

  /** Whether totals may answer a part of the range at all. */
  spansHours(range: { from: Date; to: Date }): boolean {
    return this.wholeHours(range) !== null;
  }

  /**
   * Which hours of the range the totals answer, or null when that is none. To
   * be asked after settle(), for a range usable() allows. `details` leaves out
   * the hours with too many groups.
   */
  async plan(range: { from: Date; to: Date }, projectIds: string[], state: { id: string; floor: number }, details: boolean): Promise<TotalsPlan | null> {
    const whole = this.wholeHours(range);
    const pids = [...new Set(projectIds)];
    if (!whole || pids.length === 0 || !(await this.exist())) return null;
    const mine = 'project_id IN {pids:Array(String)} AND hour >= {a:Int32} AND hour <= {b:Int32}';
    const none = "'0' AS id, 0 AS n, 0 AS e, 0 AS s, 0 AS ms, 0 AS ms_max, 0 AS detailed, 0 AS at";
    const rows = await this.run.rows<Record<'k' | 'p' | 'h' | 'token' | 'id' | 'n' | 'e' | 's' | 'ms' | 'ms_max' | 'detailed' | 'at', string | number>>(
      `SELECT 'counted' AS k, '' AS p, slot AS h, toString(sipHash64({id:String})) AS token, ${none} FROM ${HOURLY_STATE}
         WHERE step = 'totals' AND name = {id:String} AND slot >= {a:Int32} AND slot <= {b:Int32} GROUP BY slot
       UNION ALL SELECT 'touched', project_id, hour, toString(sipHash64({id:String}) + sum(token)), ${none} FROM ${HOURLY_TOUCHED} WHERE ${mine} GROUP BY project_id, hour
       UNION ALL SELECT 'total', project_id, hour, toString(token), toString(id), traces, errors, spans, duration_sum, duration_max, detailed, toUnixTimestamp64Milli(at)
         FROM ${HOURLY_TOTALS} WHERE ${mine}
       LIMIT ${MAX_PLAN_ROWS}`,
      { pids, id: state.id, a: whole[0], b: whole[1] },
    );
    if (rows.length >= MAX_PLAN_ROWS) return null;
    const key = (r: { p: string | number; h: string | number }) => `${r.h}|${r.p}`;
    const touched = new Map(rows.filter((r) => r.k === 'touched').map((r) => [key(r), r.token]));
    const totals = new Map<string, (typeof rows)[number]>();
    const untouched = rows.find((r) => r.k === 'counted')?.token;
    for (const r of rows) {
      if (r.k !== 'total' || r.token !== (touched.get(key(r)) ?? untouched)) continue;
      const other = totals.get(key(r));
      if (!other || Number(other.at) < Number(r.at)) totals.set(key(r), r);
    }
    let hours = new Map<number, HourSums>();
    const ids = new Map<number, string[]>();
    for (const { h } of rows.filter((r) => r.k === 'counted')) {
      const of = pids.map((p) => totals.get(key({ p, h })));
      // No row: nothing starts in the hour, unless something arrived since.
      // A row with a duration too long for it leaves the hour to the traces.
      if (of.some((r, i) => (r ? (details && !Number(r.detailed)) || Number(r.ms_max) >= LONGEST_TOTALLED_MS : touched.has(key({ p: pids[i], h }))))) continue;
      const found = of.filter((r) => r !== undefined);
      const add = (column: 'n' | 'e' | 's' | 'ms') => found.reduce((total, r) => total + Number(r[column]), 0);
      hours.set(Number(h), {
        traces: add('n'), errors: add('e'), spans: add('s'), durationSum: add('ms'), durationMax: Math.max(0, ...found.map((r) => Number(r.ms_max))),
      });
      ids.set(Number(h), found.map((r) => String(r.id)));
    }
    // Counting an hour that has totals is always right: so do the shortest runs of them when the rest is in too many pieces.
    const runs = spansOf([...hours.keys()].sort((a, b) => a - b)).sort((a, b) => b[1] - b[0] - (a[1] - a[0])).slice(0, MAX_SPANS - 1);
    hours = new Map([...hours].filter(([h]) => runs.some(([a, b]) => h >= a && h <= b)));
    if (hours.size === 0) return null;
    const raw: HourSpan[] = [];
    let next = traceHour(range.from.getTime());
    for (const [a, b] of runs.sort((x, y) => x[0] - y[0])) {
      if (a > next) raw.push([next, a - 1]);
      next = b + 1;
    }
    // The last hour is whole when the range ends with it.
    if (next <= traceHour(range.to.getTime())) raw.push([next, traceHour(range.to.getTime())]);
    const used = [...hours.keys()].flatMap((h) => ids.get(h)!);
    const tokens = new Map([...hours.keys()].flatMap((h) => pids.map((p) => [key({ p, h }), String(touched.get(key({ p, h })) ?? untouched)] as [string, string])));
    return details && used.length > MAX_IDS ? null : { floor: state.floor, hours, raw, ids: used, tokens, base: String(untouched), projectIds: pids, details };
  }

  /**
   * The check after a read of the plan, as columns of the state query that
   * follows every read: no hour of the plan was touched meanwhile (a trace may
   * have moved between it and the hours read from the traces), and, when the
   * details were read, none of their rows was replaced.
   */
  after(plan: TotalsPlan): AfterCheck {
    const hours = [...plan.hours.keys()];
    const params = { t_pids: plan.projectIds, t_a: Math.min(...hours), t_b: Math.max(...hours), t_ids: plan.details ? plan.ids : [], t_base: plan.base };
    const mine = 'project_id IN {t_pids:Array(String)} AND hour >= {t_a:Int32} AND hour <= {t_b:Int32}';
    return {
      columns:
        `(SELECT groupArray((toString(hour), project_id, toString(toUInt64({t_base:String}) + touch))) FROM (SELECT project_id, hour, sum(token) AS touch FROM ${HOURLY_TOUCHED} WHERE ${mine} GROUP BY project_id, hour)) AS t_touched,` +
        ` (SELECT uniqExact(id) FROM ${HOURLY_TOTALS} WHERE ${mine} AND toString(id) IN {t_ids:Array(String)}) AS t_left`,
      params,
      passed: (row) => {
        const now = new Map((row.t_touched as [string, string, string][]).map(([h, p, token]) => [`${h}|${p}`, token]));
        return [...plan.tokens].every(([k, token]) => (now.get(k) ?? plan.base) === token) && Number(row.t_left) === params.t_ids.length;
      },
    };
  }

  // --------------------------------------------------------------------------
  // Counting
  // --------------------------------------------------------------------------

  private async moment(): Promise<Moment> {
    const state = await this.long.rows<{ step: string; name: string; value: string }>(
      `SELECT step, name, value FROM ${HOURLY_STATE} FINAL WHERE step IN ('ready', 'floor')`,
    );
    const [mutations] = await this.long.rows<{ last: string; pending: string }>(
      `SELECT max(toUInt64OrZero(extract(mutation_id, '\\\\d+'))) AS last, countIf(NOT is_done) AS pending
       FROM system.mutations WHERE database = currentDatabase() AND table = 'traces'`,
    );
    return {
      id: state.find((s) => s.step === 'ready')?.name ?? '',
      floors: new Map(state.filter((s) => s.step === 'floor').map((s) => [s.name, Number(s.value)])),
      mutation: Number(mutations.last), pending: Number(mutations.pending) > 0,
    };
  }

  /**
   * Counts the closed hours that were never counted, newest first, then those
   * touched since. In statements of seconds, and for about RUN_MS: the next
   * run goes on. Several processes may do it at once, but take turns.
   */
  async keep(first: number, stopped: () => boolean): Promise<void> {
    if (Date.now() < this.notBefore) return;
    const started = Date.now();
    try {
      if (!(await this.exist())) {
        for (const table of [HOURLY_TOTALS, HOURLY_TOUCHED]) await this.long.command(`CREATE TABLE IF NOT EXISTS ${table} ${TABLES[table]}`);
      }
      // traces_hourly of a build before the index: once per process.
      if (!this.indexed) {
        const [index] = await this.long.rows(
          "SELECT 1 AS one FROM system.data_skipping_indices WHERE database = currentDatabase() AND table = {table:String} AND name = 'end_min'", { table: HOURLY },
        );
        if (!index) await this.long.command(ADD_END_INDEX);
        this.indexed = true;
      }
      const before = await this.moment();
      if (before.id === '' || before.pending) return;
      await this.cleanUp(before.floors);
      const [clock] = await this.long.rows<{ closed: string; busy: number }>(
        `SELECT intDiv(toUnixTimestamp64Milli(now64(3)) - {close:Int64}, ${HOUR_MS}) - 1 AS closed,
           (SELECT max(value) FROM ${HOURLY_STATE} WHERE step = 'keeper') > toUnixTimestamp64Milli(now64(3)) AS busy`, { close: this.o.closeMs },
      );
      if (Number(clock.busy)) return;
      const last = Number(clock.closed);
      const lowest = Math.max(1, first, before.floors.get('*') ?? 0, last - MAX_HOURS + 1);
      const goOn = () => !stopped() && Date.now() - started <= RUN_MS;

      const counted = new Set((await this.long.rows<{ slot: string }>(
        `SELECT DISTINCT slot FROM ${HOURLY_STATE} WHERE step = 'totals' AND name = {id:String}`, { id: before.id },
      )).map((r) => Number(r.slot)));
      for (let b = last; b >= lowest; b--) {
        if (counted.has(b)) continue;
        let a = b;
        while (a > lowest && !counted.has(a - 1) && b - a + 1 < this.chunk) a--;
        if (!goOn() || !(await this.count([[a, b]], null))) return;
        b = a;
      }

      const stale = await this.long.rows<{ p: string; h: number }>(
        `SELECT project_id AS p, hour AS h FROM (
           SELECT project_id, hour, sipHash64({id:String}) + sum(token) AS now_token, max(last) AS touched FROM ${HOURLY_TOUCHED}
           WHERE hour >= {a:Int32} AND hour <= {b:Int32} GROUP BY project_id, hour
         ) AS t LEFT JOIN (SELECT project_id, hour, token FROM ${HOURLY_TOTALS} FINAL WHERE hour >= {a:Int32} AND hour <= {b:Int32}) AS c USING (project_id, hour)
         WHERE token != now_token AND touched < now64(3) - toIntervalMillisecond({quiet:UInt32})
         ORDER BY h DESC LIMIT 5000`, { id: before.id, a: lowest, b: last, quiet: this.o.quietMs },
      );
      // All projects of a few hours in one statement: late partials touch the last hour of many projects at once.
      const pairs = stale.map(({ p, h }) => ({ p, h: Number(h) }))
        .filter(({ p, h }) => h >= (before.floors.get(p) ?? 0) && (this.failing.get(p) ?? 0) <= Date.now());
      const spans = (batch: { h: number }[]) => spansOf([...new Set(batch.map((x) => x.h))].sort((a, b) => a - b));
      while (pairs.length > 0) {
        const hours = [...new Set(pairs.map((x) => x.h))].slice(0, MAX_SPANS);
        const batch = pairs.filter((x) => hours.includes(x.h)).slice(0, MAX_PAIRS);
        for (const x of batch) pairs.splice(pairs.indexOf(x), 1);
        if (!goOn()) return;
        try {
          if (!(await this.count(spans(batch), batch))) return;
        } catch {
          // One project that cannot be counted (a memory limit, say) must not keep the others waiting: each alone, and the one that fails rests.
          for (const p of new Set(batch.map((x) => x.p))) {
            const own = batch.filter((x) => x.p === p);
            if (!goOn()) return;
            try {
              if (!(await this.count(spans(own), own))) return;
            } catch {
              this.failing.set(p, Date.now() + FAILING_REST_MS);
            }
          }
        }
      }
    } finally {
      this.notBefore = Date.now() + Math.max(this.o.keepMs, this.o.rest * (Date.now() - started));
    }
  }

  /** Counts hours of every project for the first time, or some projects and hours again. False when something got in the way. */
  private async count(spans: HourSpan[], pairs: { p: string; h: number }[] | null): Promise<boolean> {
    const before = await this.moment();
    if (before.id === '' || before.pending) return false;
    await this.long.command(
      `INSERT INTO ${HOURLY_STATE} (step, name, value) SELECT 'keeper', '', toUnixTimestamp64Milli(now64(3)) + {ms:Int64}`, { ms: this.o.keepMs },
    );
    const projects = pairs ? [...new Set(pairs.map((x) => x.p))] : null;
    const floor = Math.max(before.floors.get('*') ?? 0, ...(projects ?? [...before.floors.keys()]).map((p) => before.floors.get(p) ?? 0));
    const params: Record<string, unknown> = {
      build: before.id, run: randomUUID(), quiet: this.o.quietMs, most: MAX_DETAILS,
      ...(pairs ? { p_pids: projects, zp: pairs.map((x) => x.p), zh: pairs.map((x) => x.h) } : {}),
    };
    const started = Date.now();
    await this.long.command(buildTotalsSql(spans, pairs !== null, params, floor), params);
    const took = Date.now() - started;
    if (pairs === null) this.chunk = Math.max(1, Math.min(24 * 31, took < 1_000 ? this.chunk * 2 : took > 5_000 ? Math.floor(this.chunk / 2) : this.chunk));

    const after = await this.moment();
    const floors = [...after.floors].filter(([name, value]) => value !== (before.floors.get(name) ?? 0));
    if (after.id === before.id && !after.pending && after.mutation === before.mutation && floors.length === 0) {
      if (pairs === null) {
        await this.long.command(
          `INSERT INTO ${HOURLY_STATE} (step, name, value, slot) SELECT 'totals', {id:String}, 1, arrayJoin(range({a:UInt32}, {b:UInt32}))`,
          { id: before.id, a: spans[0][0], b: spans[0][1] + 1 },
        );
      }
      return true;
    }
    // A delete ran meanwhile: these may hold what it took, and it may have emptied the table before they came.
    for (const p of projects ?? []) await this.long.command(TOUCH_HOURS_SQL, { p, hours: pairs!.filter((x) => x.p === p).map((x) => x.h) });
    for (const [name, value] of floors) await this.removeBelow(name, value);
    return false;
  }

  /**
   * Removes what a count left below a floor that moved since this process last
   * looked (all floors at its first run): a count that overlapped a delete and
   * died before its own cleanup leaves it, with the names of a purged project.
   */
  private async cleanUp(floors: Map<string, number>): Promise<void> {
    const moved = [...floors].filter(([name, value]) => this.seenFloors.get(name) !== value);
    if (moved.length === 0) return;
    // Not next to a delete of these tables: the two would take the same rows, and ClickHouse cancels one. The next run looks again.
    const [busy] = await this.long.rows<{ n: string }>(
      'SELECT count() AS n FROM system.mutations WHERE database = currentDatabase() AND table IN {tables:Array(String)} AND NOT is_done',
      { tables: [HOURLY_TOTALS, HOURLY_TOUCHED] },
    );
    if (Number(busy.n) > 0) return;
    for (let i = 0; i < moved.length; i += 1_000) {
      const part = moved.slice(i, i + 1_000);
      const names = part.map(([name]) => name);
      const left = await this.long.rows<{ p: string }>(
        `SELECT DISTINCT project_id AS p FROM (SELECT project_id, hour FROM ${HOURLY_TOTALS} UNION ALL SELECT project_id, hour FROM ${HOURLY_TOUCHED})
         WHERE ${names.includes('*') ? '1' : 'project_id IN {names:Array(String)}'}
           AND hour < greatest(transform('*', {names:Array(String)}, {values:Array(Int64)}, toInt64(0)), transform(project_id, {names:Array(String)}, {values:Array(Int64)}, toInt64(0)))`,
        { names, values: part.map(([, value]) => value) },
      );
      try {
        for (const { p } of left) await this.removeBelow(p, Math.max(floors.get('*') ?? 0, floors.get(p) ?? 0));
      } catch (err) {
        if (/ABORTED|Cancelled mutating parts/i.test(String((err as Error)?.message ?? err))) return; // a delete got there first
        throw err;
      }
    }
    this.seenFloors = new Map(floors);
  }

  /** Removes the totals of hours that a delete reached; '*' stands for every project. */
  private async removeBelow(name: string, floor: number, signal?: AbortSignal): Promise<void> {
    const where = `${name === '*' ? '1' : 'project_id = {p:String}'} AND hour < {f:Int64}`;
    for (const table of [HOURLY_TOTALS, HOURLY_TOUCHED]) {
      const params = { p: name, f: floor };
      if ((await this.long.rows(`SELECT 1 AS one FROM ${table} WHERE ${where} LIMIT 1`, params, signal)).length > 0) {
        await this.long.command(`DELETE FROM ${table} WHERE ${where}`, params, signal);
      }
    }
  }

  /**
   * The nightly check: compares with `traces` every total that counts, and
   * every counted hour that reads as empty for a project (no row, no touch),
   * and touches the hours that differ. A total that is stale (touched since)
   * is not compared: it is counted again anyway. Also removes what a process that died during a count or
   * a delete left behind.
   */
  async verify(build: string, from: Date, to: Date, floors: Map<string, number>, signal: AbortSignal): Promise<number> {
    if (!(await this.exist())) return 0;
    for (const [name, value] of floors) await this.removeBelow(name, value, signal);
    const oldest = traceHour(to.getTime()) - MAX_HOURS;
    await this.long.command(`DELETE FROM ${HOURLY_STATE} WHERE step = 'totals' AND slot < {h:Int64}`, { h: Math.max(oldest, floors.get('*') ?? 0) }, signal);
    const params: Record<string, unknown> = {};
    const hours = inHoursSql('hour', [[traceHour(from.getTime()), traceHour(to.getTime())]], params);
    const wrong = await this.long.rows<{ p: string; hours: number[] }>(
      `SELECT project_id AS p, groupArray(h) AS hours FROM (
         SELECT project_id, h FROM (
           SELECT project_id, ${HOUR_SQL} AS h, 1 AS side, toInt64(1) AS n, toInt64(error = 1) AS e, toInt64(span_count) AS s, toInt64(duration_ms) AS ms
             FROM (SELECT *, duration_ms FROM traces FINAL) WHERE start_time >= {from:DateTime64(3)} AND start_time <= {to:DateTime64(3)}
           UNION ALL SELECT project_id, hour, -1, -toInt64(traces), -toInt64(errors), -toInt64(spans), -toInt64(duration_sum)
             FROM (SELECT * FROM ${HOURLY_TOTALS} FINAL WHERE ${hours}) AS c
             LEFT JOIN (SELECT project_id, hour, sum(token) AS touch FROM ${HOURLY_TOUCHED} WHERE ${hours} GROUP BY project_id, hour) AS t USING (project_id, hour)
             WHERE token = sipHash64({build:String}) + touch
         ) GROUP BY project_id, h
         HAVING (sum(n) != 0 OR sum(e) != 0 OR sum(s) != 0 OR sum(ms) != 0) AND (min(side) = -1 OR (
           h IN (SELECT slot FROM ${HOURLY_STATE} WHERE step = 'totals' AND name = {build:String})
           AND (project_id, h) NOT IN (SELECT project_id, hour FROM ${HOURLY_TOUCHED} WHERE ${hours})
           AND (project_id, h) NOT IN (SELECT project_id, hour FROM ${HOURLY_TOTALS} WHERE ${hours})
           AND h >= greatest({fs:Int64}, transform(project_id, {fn:Array(String)}, {fv:Array(Int64)}, toInt64(0)))))
         LIMIT 10000
       ) GROUP BY p SETTINGS max_threads = 2`,
      { ...params, build, from: toDateTime64(from), to: toDateTime64(to), fn: [...floors.keys()], fv: [...floors.values()], fs: floors.get('*') ?? 0 }, signal,
    );
    for (const { p, hours: differing } of wrong) await this.long.command(TOUCH_HOURS_SQL, { p, hours: differing }, signal);
    return wrong.reduce((total, w) => total + w.hours.length, 0);
  }
}
