// ============================================================================
// ClickHouse: trace summaries by start hour, for reads over a time range
// ============================================================================
// `traces` is sorted by (project_id, trace_id), so a time range reads the whole
// retained history. Materialized views keep the same partial summaries sorted
// by (project, hour of the partial's start, trace) too, and the range reads use
// those. `traces` stays the only table anyone writes to and the source of truth.
//
//   traces_hourly        the partial summaries; FINAL merges those of one trace
//                        and hour, which for most traces is the whole trace
//   traces_hourly_keys   the hours of every trace, by key hash, in small granules
//   traces_hourly_new    the keys of partials not looked at yet
//   traces_hourly_split  one row per hour of each trace with partials in several
//                        hours; those are summed over their hours when read
//   traces_hourly_totals one row of totals per project and hour, and
//   traces_hourly_touched  which of them still hold, see trace-totals.ts
//   traces_hourly_state  what the reads may use, see below
//
// Rules that keep this from ever harming `traces`:
//   - Summaries are never copied out of `traces`, so no delete can be undone.
//   - No mutation names another table: ClickHouse resolves names when it runs.
//   - The tables are emptied, never dropped. A view without its target would
//     fail the inserts into `traces`; any other error of a view is ignored
//     (materialized_views_ignore_errors) and found by the audit.
//   - Whatever is not known to be complete reads `traces`: ranges from before
//     the views (ready) or from before a delete (floor), and the hours of a
//     project in which the audit missed rows (gap).

import { isUnknownTable } from './traces-table.js';
import { randomUUID } from 'node:crypto';
import { QueryTimeoutError } from '../../core/errors.js';
import { toDateTime64 } from './query-translator.js';
import type { RepartitionRunner } from './repartition.js';
import { TraceTotals, type AfterCheck, type TotalsPlan, type TraceTotalsOptions } from './trace-totals.js';
import {
  HASH_SQL, HOUR_MS, HOUR_SQL, HOURLY, HOURLY_KEYS, HOURLY_LOCK, HOURLY_NEW, HOURLY_SPLIT, HOURLY_STATE, HOURLY_TOTALS, HOURLY_TOUCHED, inHoursSql, OBSOLETE,
  floorParams, recordSplitsSql, TABLES, touchArrivedSql, touchCutSql, touchStoredSql, traceHour, tracesOfRangeSql, VIEWS, type HourSpan,
} from './traces-by-hour-sql.js';

export {
  HOURLY, HOURLY_KEYS, HOURLY_LOCK, HOURLY_NEW, HOURLY_SPLIT, HOURLY_STATE, HOURLY_TOTALS, HOURLY_TOUCHED, traceHour,
} from './traces-by-hour-sql.js';

export interface TracesByHourOptions {
  /** Create the views when they are missing; false only keeps existing ones in order. Default true. */
  build?: boolean;
  /** Pause between two passes. */
  passMs?: number;
  /** Shortest time between two audits, all processes together. */
  auditMs?: number;
  /** Wait after the views are created, so inserts that started before are stored. */
  settleMs?: number;
  /** A lock older than this belongs to a dead process. A build stops itself well before. */
  staleMs?: number;
  /** Pause after a failed build, doubled each time up to an hour. */
  retryMs?: number;
  /** A nightly check that the new traces did not hold still for is tried again this much later, this many times. */
  verifyAgainMs?: number;
  verifyAgain?: number;
  /** The tables of one insert are committed one after the other: wait this long before trusting a part to be everywhere. */
  graceMs?: number;
  /**
   * How long a read waits for settle() before it reads `traces`. Settle after a large flush takes a second or two
   * (a touch and the splits, each a key lookup per arrival), while `traces` costs the whole history.
   */
  readWaitMs?: number;
  /** Reads by hour when that reads less than this share of the rows `traces` would; Infinity always does. */
  rowShare?: number;
  /** Live tail windows longer than half a minute are read by key when they hold at most this many partials (readWindow). */
  windowTraces?: number;
  /** Totals answer for projects with this many traces. A smaller one is counted faster than the totals are looked up. */
  totalsFrom?: number;
  /** How long a delete waits for one statement before it fails. The server goes on with it. */
  deleteWaitMs?: number;
  /** How long the nightly check may take. */
  verifyMs?: number;
  /** With more unseen keys than this the tables start again. */
  maxBacklog?: number;
  /** First complete hour of a build (test seam); default the hour after it. */
  firstHour?: number;
  /** Totals per hour on top; false keeps none and reads none (test seam). */
  totals?: TraceTotalsOptions | false;
  log?: (message: string) => void;
}

const DEFAULTS = {
  build: true, totals: {}, passMs: 5_000, auditMs: 60_000, settleMs: 30_000, staleMs: 15 * 60_000, retryMs: 60_000, graceMs: 2_000,
  readWaitMs: 5_000, rowShare: 0.5, totalsFrom: 1_000_000, windowTraces: 2_000, maxBacklog: 20_000_000, deleteWaitMs: 2 * 60_000, verifyMs: 10 * 60_000,
  verifyAgainMs: 20 * 60_000, verifyAgain: 3,
};
/** For tests on a new database: ready at once, for any range, however little it holds. */
export const TRACES_ALWAYS_BY_HOUR: TracesByHourOptions = { settleMs: 0, firstHour: -(2 ** 31), rowShare: Infinity, readWaitMs: 10_000, passMs: 200, totals: { minHours: 1, closeMs: 0, quietMs: 500, keepMs: 1_000, rest: 1 } };
/** Keys handled by one statement; parts of traces larger than 10 times this are left to verify(). */
const BATCH_ROWS = 500_000;
const MAX_GAPS = 10_000;
/** Rows of `traces FINAL` read per second by the reads of a range (list and stats over 30M to 60M rows on bench190: 5M to 6.4M). */
const READ_RATE = 5_000_000;

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref(); });
/** Waits for `work` up to `ms`. Aborts its statements then, so that none keeps a connection busy. */
async function within<T>(ms: number, message: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(new Error(message)); abort.abort(); }, ms);
  });
  const running = work(abort.signal);
  running.catch(() => undefined); // it fails by itself after the abort
  try {
    return await Promise.race([running, late]);
  } finally {
    clearTimeout(timer);
  }
}
const errorText = (err: unknown) => String((err as Error)?.message ?? err);
/** A mutation that ClickHouse cancelled, for instance because another one took its parts. */
const ABORTED = /ABORTED|Cancelled mutating parts/i;

interface Part { name: string; rows: number; lo: number; hi: number; ageMs: number }
/** Rows of the spans in traces_hourly, and of the projects in `traces`. */
interface Size { hourly: number; whole: number }
type Range = { from: Date; to: Date; projectIds?: string[] };

/** The by-hour tables of one database, as one process sees them. */
export class TracesByHour {
  private readonly o: Omit<typeof DEFAULTS, 'totals'> & TracesByHourOptions;
  private readonly totals: TraceTotals;
  private readonly readsTotals: boolean;
  /** The build that the last window read found in use. */
  private seenBuild: string | null = null;
  private stopped = false;
  private running: Promise<void> | null = null;
  private next: Promise<void> | null = null;
  private failures = 0;
  private buildNotBefore = 0;
  private checkAgain: ReturnType<typeof setTimeout> | undefined;
  private lastMessage = '';
  /** The floors as the last parts() saw them (floorParams). A later delete only makes a touch reach hours nobody reads. */
  private floors: Record<string, unknown> = floorParams([]);

  /** `run` serves the reads, `long` (no time limit) the rest. */
  constructor(private readonly run: RepartitionRunner, private readonly long: RepartitionRunner = run, options: TracesByHourOptions = {}) {
    this.o = { ...DEFAULTS, ...options };
    // Every process touches and checks the totals; `totals: false` only keeps this one from reading and counting them.
    this.totals = new TraceTotals(run, long, this.o.totals === false ? {} : this.o.totals);
    this.readsTotals = this.o.totals !== false;
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.checkAgain);
  }

  private log(message: string): void {
    if (message === this.lastMessage) return; // a retry that fails the same way
    this.lastMessage = message;
    (this.o.log ?? ((m: string) => console.warn(m)))(`[ClickHouse] ${message}`);
  }

  private async exists(table: string): Promise<boolean> {
    return (await this.long.rows('SELECT 1 AS one FROM system.tables WHERE database = currentDatabase() AND name = {table:String}', { table })).length > 0;
  }

  /** The active parts of a table. Also takes the floors along for the touches of recordSplits, which follows: one round trip less. */
  private async parts(table: string): Promise<Part[]> {
    const rows = await this.long.rows<Record<keyof Part, string | number> & { floors: [string, string][] }>(
      `SELECT name, rows, min_block_number AS lo, max_block_number AS hi, 1000 * dateDiff('second', modification_time, now()) AS ageMs,
         (SELECT groupArray((name, toString(value))) FROM ${HOURLY_STATE} FINAL WHERE step = 'floor') AS floors
       FROM system.parts WHERE database = currentDatabase() AND table = {table:String} AND active ORDER BY lo`, { table },
    );
    if (rows.length > 0) this.floors = floorParams(rows[0].floors.map(([name, value]) => ({ name, value })));
    return rows.map((p) => ({ name: String(p.name), rows: Number(p.rows), lo: Number(p.lo), hi: Number(p.hi), ageMs: Number(p.ageMs) }));
  }

  private mark(step: string, names: string[], value: number): Promise<void> {
    return this.long.command(
      `INSERT INTO ${HOURLY_STATE} (step, name, value) SELECT {step:String}, arrayJoin({names:Array(String)}), {value:Int64}`, { step, names, value },
    );
  }

  // --------------------------------------------------------------------------
  // Reads
  // --------------------------------------------------------------------------

  /**
   * Runs `query` by hour when that is correct and cheaper for traces starting
   * in the range, otherwise on `traces`. Only a time limit of the query itself
   * is passed on: after any other trouble the answer comes from `traces`.
   * `query` gets the floor for tracesOfRangeSql, or null to read `traces`.
   * `byTotals` answers from the totals of the hours that have them and the
   * traces of the others; it comes first, and undefined means it could not.
   */
  async read<T>(
    range: Range, query: (floor: number | null) => Promise<T>,
    byTotals?: { details: boolean; read: (plan: TotalsPlan) => Promise<T | undefined> },
  ): Promise<T> {
    try {
      // The state and the size in one statement, and the state again after the read.
      const sized = this.o.rowShare === Infinity ? undefined : this.estimateColumns(range);
      const first = await this.usable(range, sized);
      const state = first?.state ?? null;
      // Emptied, deleted from or found incomplete meanwhile: do not trust the result.
      const holds = async (check?: AfterCheck) => {
        const after = await this.usable(range, check);
        return after?.state.id === state?.id && after?.state.floor === state?.floor && (!check || check.passed(after!.extra));
      };
      const size = first ? this.size(first.extra) : null;
      const totals = byTotals && range.projectIds && this.readsTotals && this.totals.spansHours(range) && size && size.whole >= this.o.totalsFrom ? this.totals : null;
      const byHour = size !== null && this.narrows(size);
      if (state && (byHour || totals) && (await this.settled(this.waitFor(size!)))) {
        const plan = (await totals?.plan(range, range.projectIds!, state, byTotals!.details)) ?? null;
        if (plan && (byHour || this.fewRaw(range, plan.raw) || this.narrows(await this.estimate(range, plan.raw)))) {
          const result = await byTotals!.read(plan);
          if (result !== undefined && (await holds(totals!.after(plan)))) return result;
        }
        if (byHour) {
          const result = await query(state.floor);
          if (await holds()) return result;
        }
      }
    } catch (err) {
      if (err instanceof QueryTimeoutError) throw err;
      if (!isUnknownTable(err)) this.log(`Reading the whole traces table instead of by hour: ${errorText(err)}`);
    }
    return query(null);
  }

  /**
   * Runs `query`, which must select from tracesOfWindowSql, for a range of
   * minutes; undefined when it has to go through read(). That source needs no
   * settle(), so a poll of the live tail is two statements.
   */
  async readWindow<T>(range: Range, query: () => Promise<T>, counted = false): Promise<T | undefined> {
    try {
      // It costs a key lookup per trace in the window: a longer window first counts them, and is read this way only when they are few.
      if (counted && (await this.windowTraces(range)) > this.o.windowTraces) return undefined;
      // The same build before and after, and no delete reached the range: the tables were complete all the time.
      const before = this.seenBuild ?? (await this.usable(range))?.state.id ?? null;
      const result = before === null ? undefined : await query();
      if (result === undefined) return undefined;
      this.seenBuild = (await this.usable(range))?.state.id ?? null;
      return this.seenBuild === before ? result : undefined;
    } catch (err) {
      if (err instanceof QueryTimeoutError) throw err;
      this.seenBuild = null;
      return undefined; // read() finds out and says why
    }
  }

  /** Partial summaries in traces_hourly that start in the range: an upper bound of its traces. */
  private async windowTraces({ from, to, projectIds }: Range): Promise<number> {
    const [row] = await this.run.rows<{ n: string }>(
      `SELECT count() AS n FROM ${HOURLY} WHERE project_id IN {pids:Array(String)} AND hour >= {a:Int32} AND hour <= {b:Int32}
         AND start_time >= {from:DateTime64(3)} AND start_time <= {to:DateTime64(3)}`,
      { pids: projectIds ?? [], a: traceHour(from.getTime()), b: traceHour(to.getTime()), from: toDateTime64(from), to: toDateTime64(to) },
    );
    return Number(row.n);
  }

  /** Whether the tables are in use at all. */
  async ready(): Promise<boolean> {
    return (await this.exists(HOURLY_STATE)) && (await this.long.rows(`SELECT 1 AS one FROM ${HOURLY_STATE} WHERE step = 'ready'`)).length > 0;
  }

  /** The build and the floor when every hour of the range is complete for the projects. Asked each time: any process may change it. */
  private async usable(
    { from, to, projectIds }: Range, extra?: { columns: string; params: Record<string, unknown> },
  ): Promise<{ state: { id: string; floor: number }; extra: Record<string, unknown> } | null> {
    const mine = projectIds ? 'name IN {pids:Array(String)}' : '1';
    const [row] = await this.run.rows<Record<string, unknown> & { id: string; first: string; floor: string; gaps: string }>(
      `SELECT anyIf(name, step = 'ready') AS id, anyIf(value, step = 'ready') AS first,
         maxIf(value, step = 'floor' AND (name = '*' OR ${mine})) AS floor,
         countIf(step = 'gap' AND ${mine} AND value >= {a:Int32} AND value <= {b:Int32}) AS gaps${extra ? `, ${extra.columns}` : ''}
       FROM ${HOURLY_STATE} WHERE step IN ('ready', 'floor', 'gap')`,
      { ...extra?.params, pids: projectIds ?? [], a: traceHour(from.getTime()), b: traceHour(to.getTime()) },
    );
    const [hour, floor] = [traceHour(from.getTime()), Number(row.floor)];
    return row.id !== '' && hour >= Number(row.first) && hour >= floor && Number(row.gaps) === 0 ? { state: { id: row.id, floor }, extra: row } : null;
  }

  /** Whether the range reads much less by hour than `traces` does, by the row counts of the two primary indexes. */
  private narrows({ hourly, whole }: Size): boolean {
    return this.o.rowShare === Infinity || hourly < whole * this.o.rowShare;
  }

  /** Columns of the estimate: rows of the spans in traces_hourly and of the projects in `traces`, from the primary indexes. */
  private estimateColumns({ from, to, projectIds }: Range, spans: HourSpan[] = [[traceHour(from.getTime()), traceHour(to.getTime())]]) {
    const project = projectIds ? 'project_id IN {e_pids:Array(String)}' : '1';
    const estimate = (table: string, where: string) => `(SELECT sum(rows) FROM (EXPLAIN ESTIMATE SELECT count() FROM ${table} WHERE ${where}))`;
    const params: Record<string, unknown> = { e_pids: projectIds ?? [] };
    const hours = inHoursSql('hour', spans, params);
    return { columns: `${estimate(HOURLY, `${project} AND ${hours}`)} AS e_hourly, ${estimate('traces', project)} AS e_whole`, params };
  }

  private size(row: Record<string, unknown>): Size {
    return this.o.rowShare === Infinity ? { hourly: 0, whole: Infinity } : { hourly: Number(row.e_hourly), whole: Number(row.e_whole) };
  }

  private async estimate(range: Range, spans?: HourSpan[]): Promise<Size> {
    if (this.o.rowShare === Infinity) return { hourly: 0, whole: Infinity };
    const { columns, params } = this.estimateColumns(range, spans);
    const [row] = await this.run.rows<Record<string, unknown>>(`SELECT ${columns}`, params);
    return this.size(row);
  }

  /**
   * How long a read may wait for settle(): never longer than reading `traces` instead would take, by its estimated
   * rows at READ_RATE. A small project then reads `traces` right after a flush, which is what costs it least.
   */
  private waitFor({ whole }: Size): number {
    return whole === Infinity ? this.o.readWaitMs : Math.min(this.o.readWaitMs, (whole / READ_RATE) * 1000);
  }

  /** Whether the hours left to read are few enough to need no estimate: the first and last of a long range. */
  private fewRaw({ from, to }: Range, raw: HourSpan[]): boolean {
    const hours = raw.reduce((total, [a, b]) => total + b - a + 1, 0);
    return hours <= Math.max(3, (to.getTime() - from.getTime()) / HOUR_MS / 10);
  }

  /** False when settle() takes too long. */
  private async settled(maxMs = this.o.readWaitMs): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), maxMs); });
    try {
      return await Promise.race([this.settle().then(() => true), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  // --------------------------------------------------------------------------
  // Settle
  // --------------------------------------------------------------------------

  /**
   * Records the hours of every split trace that arrived before the call, and
   * touches the totals that the arrivals change. Reads only key hashes, so it
   * costs what arrived. Callers that wait share one run:
   * the one after the current, which may have looked before their traces arrived.
   */
  settle(): Promise<void> {
    if (!this.next) {
      const next = (async () => {
        await this.running?.catch(() => undefined);
        this.next = null;
        this.running = this.settleNew();
        await this.running;
      })();
      next.catch(() => undefined); // a read may have stopped waiting
      this.next = next;
    }
    return this.next;
  }

  private async settleNew(): Promise<void> {
    let todo = await this.parts(HOURLY_NEW);
    const handled = new Set<string>();
    let missed = false;
    for (let round = 0; todo.length > 0; round++) {
      if (round === 10) throw new MergingError('the new traces keep being merged');
      if (todo.reduce((sum, p) => sum + p.rows, 0) > this.o.maxBacklog) throw new BacklogError('too many traces were not looked at');
      const again = await this.recordSplits(HOURLY_NEW, todo, '1', missed);
      const now = await this.parts(HOURLY_NEW);
      const active = new Set(now.map((p) => p.name));
      // A second touch is blind to a part merged away meanwhile: the merged one is then taken with every hour of its traces.
      missed = again && todo.some((o) => !active.has(o.name) && now.some((n) => n.lo <= o.lo && n.hi >= o.hi));
      for (const p of todo.filter((t) => active.has(t.name))) {
        handled.add(p.name);
        if (p.ageMs > this.o.graceMs) await this.long.command(`ALTER TABLE ${HOURLY_NEW} DROP PART '${p.name}'`).catch(() => undefined);
      }
      // A part that was merged meanwhile may not have been read: its rows are in a new one.
      todo = todo.every((p) => active.has(p.name)) ? [] : (await this.parts(HOURLY_NEW)).filter((p) => !handled.has(p.name));
    }
  }

  /**
   * `touch` selects among the rows those whose hours need a new total, `every`
   * touches all hours of their traces. True when a second touch was called for.
   */
  private async recordSplits(table: string, parts: Part[], touch = '1', every = false): Promise<boolean> {
    let again = false;
    for (let i = 0; i < parts.length;) {
      const names = [parts[i].name];
      for (let rows = parts[i++].rows; i < parts.length && rows + parts[i].rows <= BATCH_ROWS; i++) {
        rows += parts[i].rows;
        names.push(parts[i].name);
      }
      const source = `SELECT project_id, trace_id FROM ${table} WHERE _part IN {names:Array(String)}`;
      const touches = await this.totals.exist();
      // The touch first: were the process to die in between, the next one would not see any more which splits are new.
      const floors = this.floors;
      const keys = touches ? new Set((await this.parts(HOURLY_KEYS)).map((p) => p.name)) : null;
      const started = Date.now();
      if (touches) await this.long.command(touchArrivedSql(`${source} AND ${touch}`, every), { names, ...floors });
      await this.long.command(recordSplitsSql(source), { names });
      if (!keys) continue;
      // An hour may be counted quietMs after its last touch, and the splits must be there by then; this measures from before the touch.
      if (Date.now() - started > this.totals.quietMs * 0.8) {
        again = true;
        await this.long.command(touchArrivedSql(`${source} AND ${touch}`, true), { names, ...floors });
        continue;
      }
      // The record reads the keys again. A partial stored since the touch read them
      // is recorded as split now and no later touch takes its hour, so a count made
      // meanwhile would keep the trace there. Its key is in a part that was not
      // there before the touch: nothing stored meanwhile, nothing to read.
      const fresh = (await this.parts(HOURLY_KEYS)).map((p) => p.name).filter((name) => !keys.has(name));
      if (fresh.length === 0) continue;
      again = true;
      await this.long.command(touchStoredSql(source), { names, fresh });
    }
    return again;
  }

  // --------------------------------------------------------------------------
  // Maintenance
  // --------------------------------------------------------------------------

  /** Runs passes until stop(). Never rejects. */
  async maintain(): Promise<void> {
    while (!this.stopped) {
      await this.pass().catch((err) => {
        if (!this.stopped) this.log(`Keeping trace summaries by hour failed, a later pass tries again: ${errorText(err)}`);
      });
      await this.wait(this.o.passMs);
    }
  }

  /** Sleeps, but not past stop(). */
  private async wait(ms: number): Promise<void> {
    for (const until = Date.now() + ms; !this.stopped && Date.now() < until;) await sleep(Math.min(250, ms));
  }

  /** Builds when there is no build, otherwise settles and audits. */
  async pass(): Promise<void> {
    const has = await this.exists(HOURLY_STATE);
    const [ready] = has ? await this.long.rows<{ value: string }>(`SELECT value FROM ${HOURLY_STATE} WHERE step = 'ready'`) : [];
    if (!ready) {
      if (this.o.build && !this.stopped) await this.tryBuild(); // a stopping process starts no build: it would hold the lock past its end
      return;
    }
    try {
      await this.settle();
      await this.audit(Number(ready.value));
      if (this.o.build && this.readsTotals && !this.stopped) await this.totals.keep(Number(ready.value), () => this.stopped);
    } catch (err) {
      if (!(err instanceof BacklogError)) throw err;
      this.log(`${err.message}; the trace summaries by hour start again`);
      await this.tryBuild();
    }
  }

  /** Drops what unreleased versions left, once at start. */
  async dropObsolete(): Promise<void> {
    for (const name of OBSOLETE) if (await this.exists(name)) await this.long.command(`DROP TABLE IF EXISTS ${name} SYNC`);
  }

  private async tryBuild(): Promise<void> {
    if (Date.now() < this.buildNotBefore) return;
    try {
      await this.build();
      this.failures = 0;
    } catch (err) {
      this.buildNotBefore = Date.now() + Math.min(60 * 60_000, this.o.retryMs * 2 ** this.failures++);
      throw err;
    }
  }

  /** Without views there is nothing to fail or to fill; the tables stay, empty, so a view can never lack its target. */
  private async clear(command: (query: string) => Promise<void>): Promise<void> {
    await command(`TRUNCATE TABLE ${HOURLY_STATE} SYNC`); // no read uses the rest from here on
    for (const view of Object.keys(VIEWS)) await command(`DROP VIEW IF EXISTS ${view} SYNC`);
    for (const table of Object.keys(TABLES)) await command(`TRUNCATE TABLE ${table} SYNC`);
  }

  /**
   * Starts from empty tables, always. The views see every partial from their
   * creation on; of the traces stored before only the hours are recorded, to
   * know that a late partial does not start a new trace. False when another
   * process is at it.
   */
  async build(): Promise<boolean> {
    const id = randomUUID();
    if (this.stopped || !(await this.lock(id))) return false;
    const mine = async () => (await this.long.rows<{ comment: string }>(
      `SELECT comment FROM system.tables WHERE database = currentDatabase() AND name = '${HOURLY_LOCK}'`,
    ))[0]?.comment === id;
    // A process that was frozen until another took its lock may just have emptied a table of that build: no read may trust it then.
    const step = async (query: string) => {
      await this.long.command(query);
      if (await mine()) return;
      await this.long.command(`TRUNCATE TABLE ${HOURLY_STATE} SYNC`);
      throw new Error('another process started again');
    };
    try {
      for (const [name, ddl] of Object.entries(TABLES)) await step(`CREATE TABLE IF NOT EXISTS ${name} ${ddl}`);
      await this.clear(step);
      for (const [name, ddl] of Object.entries(VIEWS)) await step(`CREATE MATERIALIZED VIEW IF NOT EXISTS ${name} ${ddl}`);
      await this.wait(this.o.settleMs); // inserts that started without the views
      if (this.stopped) throw new Error('the process is stopping');

      const [last] = await this.long.rows<{ hi: string }>("SELECT max(max_block_number) AS hi FROM system.parts WHERE database = currentDatabase() AND table = 'traces' AND active");
      await step(
        `INSERT INTO ${HOURLY_KEYS} (key_hash, hour, end_time) SELECT ${HASH_SQL}, ${HOUR_SQL}, end_time FROM traces
         SETTINGS max_threads = 2, max_execution_time = ${Math.ceil(this.o.staleMs / 2000)}`,
      );
      const [now] = await this.long.rows<{ ms: string }>('SELECT toUnixTimestamp64Milli(now64(3)) AS ms');
      const first = this.o.firstHour ?? traceHour(Number(now.ms)) + 1;
      // Stored already although they start later: clients with a wrong clock.
      await step(`INSERT INTO ${HOURLY_STATE} (step, name, value) SELECT DISTINCT 'gap', project_id, ${HOUR_SQL} AS h FROM traces WHERE h >= ${first}`);
      await this.mark('audit', [''], Number(last.hi));
      await this.mark('ready', [id], first);
      this.log('Trace summaries are kept by hour from the next hour on; ranges that start earlier read the whole traces table');
      return true;
    } catch (err) {
      if (await mine().catch(() => false)) await this.clear((query) => this.long.command(query)).catch(() => undefined);
      throw err;
    } finally {
      if (await mine().catch(() => false)) await this.long.command(`DROP TABLE IF EXISTS ${HOURLY_LOCK} SYNC`).catch(() => undefined);
    }
  }

  /** CREATE TABLE succeeds for one process only. Nothing but another build ever waits for this lock. */
  private async lock(id: string): Promise<boolean> {
    const [held] = await this.long.rows<{ ms: string }>(
      `SELECT 1000 * dateDiff('second', metadata_modification_time, now()) AS ms FROM system.tables WHERE database = currentDatabase() AND name = '${HOURLY_LOCK}'`,
    );
    if (held) {
      // A negative staleMs takes every lock for stale (tests): the age itself is negative after the server clock steps back.
      if (this.o.staleMs >= 0 && Number(held.ms) <= this.o.staleMs) return false;
      await this.long.command(`DROP TABLE IF EXISTS ${HOURLY_LOCK} SYNC`);
      await sleep(Math.min(5_000, this.o.staleMs)); // a holder past its last check has written its mark by then, and clear() removes it
    }
    try {
      await this.long.command(`CREATE TABLE ${HOURLY_LOCK} (x UInt8) ENGINE = MergeTree ORDER BY x COMMENT '${id}'`);
      return true;
    } catch (err) {
      if (/already exists/i.test(errorText(err))) return false;
      throw err;
    }
  }

  // --------------------------------------------------------------------------
  // Checks against traces
  // --------------------------------------------------------------------------

  /**
   * Looks at the parts written to `traces` since the last audit, so it costs
   * what arrived: their traces must be in the other tables. A flush that is not
   * makes the hours of all its traces a gap. Misses a lost flush that only
   * extended known traces; verify() finds that.
   */
  async audit(first: number): Promise<void> {
    const [last] = await this.long.rows<{ block: string; age: string }>(
      `SELECT value AS block, 1000 * dateDiff('second', at, now()) AS age FROM ${HOURLY_STATE} FINAL WHERE step = 'audit'`,
    );
    if (!last || Number(last.age) < this.o.auditMs) return;
    const block = Number(last.block);
    const all = await this.parts('traces');
    const top = Math.max(0, ...all.map((p) => p.hi));
    if (top < block) throw new BacklogError('the traces table was replaced');
    const fresh = all.filter((p) => p.hi > block);
    const young = fresh.filter((p) => p.ageMs <= this.o.graceMs);
    await this.mark('audit', [''], block); // the other processes leave this one to us
    // Parts are merged, so a new one holds old traces as well: those that arrived since the last audit count. A minute covers a slow insert.
    const [seen] = await this.long.rows<{ since: string; now: string }>(
      `SELECT maxIf(value, step = 'seen') AS since, toUnixTimestamp(now()) AS now FROM ${HOURLY_STATE}`,
    );
    const parts = fresh.filter((p) => !young.includes(p) && p.rows <= 10 * BATCH_ROWS);
    for (const p of parts) await this.auditPart(p, first, Number(seen.since) - 60);
    await this.mark('seen', [''], Number(seen.now));
    await this.mark('audit', [''], Math.max(block, Math.min(top, ...young.map((p) => p.lo - 1))));
  }

  private async auditPart(part: Part, first: number, since: number): Promise<void> {
    await this.recordSplits('traces', [part], `toUnixTimestamp(updated_at) >= ${since}`); // in case the keys did not reach traces_hourly_new
    const rows = 'FROM traces WHERE _part = {part:String}';
    const params = { part: part.name };
    // Hours a delete reached are gone here, while a trace that goes on may still start in one of them in `traces`.
    const floors = `SELECT name, value FROM ${HOURLY_STATE} FINAL WHERE step = 'floor'`;
    const lost = await this.long.rows<{ s: string | number }>(
      `SELECT DISTINCT s FROM (SELECT project_id, trace_id, toUnixTimestamp(updated_at) AS s, ${HOUR_SQL} AS h, ${HASH_SQL} AS key ${rows}) AS flushed
       LEFT JOIN (${floors}) AS f ON f.name = flushed.project_id
       WHERE h >= greatest(${first}, f.value, (SELECT max(value) FROM (${floors} AND name = '*'))) AND (
         (project_id, h, trace_id) NOT IN (SELECT project_id, hour, trace_id FROM ${HOURLY}
            WHERE (project_id, hour, trace_id) IN (SELECT project_id, ${HOUR_SQL}, trace_id ${rows}))
         OR (key, h) NOT IN (SELECT key_hash, hour FROM ${HOURLY_KEYS} WHERE key_hash IN (SELECT ${HASH_SQL} ${rows})))
       LIMIT ${MAX_GAPS} SETTINGS max_threads = 2`, params,
    );
    if (lost.length === 0) return;
    const flushed = `${rows} AND toUnixTimestamp(updated_at) IN (${lost.map((r) => Number(r.s)).join(', ')})`;
    await this.long.command(
      `INSERT INTO ${HOURLY_STATE} (step, name, value) SELECT DISTINCT 'gap', project_id, h FROM (
         SELECT project_id, ${HOUR_SQL} AS h ${flushed}
         UNION ALL SELECT project_id, hour AS h FROM (SELECT project_id, ${HASH_SQL} AS key_hash ${flushed}) AS t
         INNER JOIN (SELECT key_hash, hour FROM ${HOURLY_KEYS} WHERE key_hash IN (SELECT ${HASH_SQL} ${flushed})) AS k USING (key_hash))`, params,
    );
    this.log(`Some trace summaries did not reach the tables by hour; the hours concerned are read from traces (${lost.length} flushes)`);
  }

  /**
   * The full check: every closed hour of every project must have the same
   * traces and spans as `traces`. Reads both tables once, so only the nightly
   * retention runs it. Hours that differ become gaps, and projects that
   * `traces` no longer has (purged by a version without these tables) go.
   */
  async verify(): Promise<void> {
    await within(this.o.verifyMs, 'it took too long', (signal) => this.check(signal));
  }

  /**
   * verify() for the nightly retention. When the new traces do not hold still
   * for it, it is tried again later: it is what corrects whatever else went
   * wrong, and the next retention is a day away.
   */
  async verifyTonight(again = this.o.verifyAgain): Promise<void> {
    clearTimeout(this.checkAgain);
    try {
      await this.verify();
    } catch (err) {
      if (!(err instanceof MergingError)) throw err;
      if (again <= 0) {
        // Not through log(), which leaves out a line that repeats the last one: tomorrow's counts as well.
        (this.o.log ?? ((m: string) => console.warn(m)))(`[ClickHouse] The trace summaries by hour were not checked tonight: ${err.message}`);
        return;
      }
      this.checkAgain = setTimeout(() => {
        if (this.stopped) return;
        this.verifyTonight(again - 1).catch((e) => this.log(`Checking the trace summaries by hour failed: ${errorText(e)}`));
      }, this.o.verifyAgainMs).unref();
    }
  }

  private async check(signal: AbortSignal): Promise<void> {
    if (!(await this.exists(HOURLY_STATE))) return;
    const state = await this.long.rows<{ step: string; name: string; value: string }>(`SELECT step, name, value FROM ${HOURLY_STATE} FINAL WHERE step IN ('ready', 'floor')`, {}, signal);
    const ready = state.find((s) => s.step === 'ready');
    if (!ready) return;
    const floors = new Map(state.filter((s) => s.step === 'floor').map((s) => [s.name, Number(s.value)]));
    const named = [HOURLY, HOURLY_SPLIT, ...((await this.totals.exist()) ? [HOURLY_TOTALS, HOURLY_TOUCHED] : [])];
    const orphans = async () => (await this.long.rows<{ p: string }>(
      `SELECT DISTINCT project_id AS p FROM (${named.map((table) => `SELECT DISTINCT project_id FROM ${table}`).join(' UNION ALL ')})
       WHERE project_id NOT IN (SELECT DISTINCT project_id FROM traces) SETTINGS max_threads = 2`, {}, signal,
    )).map((r) => r.p);
    const from = new Date(Math.max(0, Number(ready.value) * HOUR_MS));
    const to = new Date(Math.trunc(Date.now() / HOUR_MS) * HOUR_MS - HOUR_MS - 1);
    const differing = async () => {
      await this.settle();
      const params: Record<string, unknown> = { p_from: toDateTime64(from), p_to: toDateTime64(to) };
      const range = 'start_time >= {p_from:DateTime64(3)} AND start_time <= {p_to:DateTime64(3)}';
      const rows = await this.long.rows<{ p: string; h: number }>(
        `SELECT project_id AS p, h FROM (
           SELECT project_id, ${HOUR_SQL} AS h, 1 AS n, toInt64(span_count) AS s FROM traces FINAL WHERE ${range}
           UNION ALL SELECT project_id, ${HOUR_SQL} AS h, -1 AS n, -toInt64(span_count) AS s FROM ${tracesOfRangeSql({ from, to }, false, params, Math.max(0, ...floors.values()))})
         GROUP BY p, h HAVING sum(n) != 0 OR sum(s) != 0 LIMIT ${MAX_GAPS + 1} SETTINGS max_threads = 2`, params, signal,
      );
      return new Map(rows.filter((r) => Number(r.h) >= Math.max(floors.get('*') ?? 0, floors.get(r.p) ?? 0)).map((r) => [`${r.p}|${r.h}`, r]));
    };
    // Traces that arrive between two reads look like a difference: it must be there twice.
    const [gone, before] = [await orphans(), await differing()];
    if (gone.length > 0 || before.size > 0) await sleep(this.o.graceMs);
    const still = gone.length > 0 ? (await orphans()).filter((p) => gone.includes(p)) : [];
    for (let i = 0; i < still.length; i += 500) {
      for (const table of [HOURLY_NEW, ...named]) {
        await this.long.command(`DELETE FROM ${table} WHERE project_id IN {gone:Array(String)}`, { gone: still.slice(i, i + 500) }, signal);
      }
    }
    const wrong = (await this.totals.verify(ready.name, from, to, floors, signal)) ?? 0;
    if (wrong > 0) this.log(`The totals of ${wrong} hours of traces differ from traces; they are counted again`);
    if (before.size === 0) return;
    const gaps = [...(await differing())].filter(([key, r]) => before.has(key) && !still.includes(r.p)).map(([, r]) => r);
    if (gaps.length === 0 || signal.aborted) return;
    this.log(`Trace summaries by hour differ from traces in ${gaps.length} hours; those are read from traces`);
    if (before.size > MAX_GAPS) {
      await this.tryBuild();
      return;
    }
    for (const p of new Set(gaps.map((g) => g.p))) {
      await this.long.command(
        `INSERT INTO ${HOURLY_STATE} (step, name, value) SELECT 'gap', {p:String}, arrayJoin({hours:Array(Int32)})`,
        { p, hours: gaps.filter((g) => g.p === p).map((g) => Number(g.h)) },
      );
    }
  }

  // --------------------------------------------------------------------------
  // Deletes
  // --------------------------------------------------------------------------

  /**
   * Deletes the partial summaries that end in the range, of the projects or of
   * all. `traces` comes first and by the same statement as without the tables
   * here; what arrives during the delete stays. The other tables get the same
   * condition on their own rows. The ranges that reach into the deleted time
   * read `traces` from then on, and later ones the traces that started in it.
   */
  async delete({ projectIds, from, to }: { projectIds?: string[]; from?: Date; to: Date }): Promise<void> {
    const params: Record<string, unknown> = { pids: projectIds ?? [], to: toDateTime64(to), ...(from ? { from: toDateTime64(from) } : {}) };
    const project = projectIds ? 'project_id IN {pids:Array(String)}' : '1';
    const ended = from ? 'end_time >= {from:DateTime64(3)} AND end_time <= {to:DateTime64(3)}' : 'end_time < {to:DateTime64(3)}';
    const remove = async (table: string, where: string) => {
      if (table !== 'traces' && !(await this.exists(table))) return;
      if ((await this.long.rows(`SELECT 1 AS one FROM ${table} WHERE ${where} LIMIT 1`, params)).length === 0) return;
      // Without room on the disk, or with the merges busy, a delete waits: the retention of everyone else must not wait with it.
      const once = () => within(this.o.deleteWaitMs, `The delete on ${table} did not finish in time; ClickHouse goes on with it, check its free disk space and its merges`,
        (signal) => this.long.command(`DELETE FROM ${table} WHERE ${where}`, params, signal));
      // Another process may delete the same rows of the totals at the same moment (TraceTotals.cleanUp); ClickHouse then
      // cancels one of the two. A delete changes nothing the second time, so it is sent again.
      await once().catch((err) => (ABORTED.test(errorText(err)) ? once() : Promise.reject(err)));
    };
    const now = Date.now();
    const floor = traceHour(Math.min(to.getTime(), now)) + 1;
    const touchCut = async () => {
      if (await this.exists(HOURLY_TOUCHED)) await this.long.command(touchCutSql(project, ended), { ...params, f: floor });
    };
    if (await this.exists(HOURLY_STATE)) {
      await this.mark('floor', projectIds ?? ['*'], floor);
      await touchCut();
    }
    try {
      await remove('traces', `${project} AND ${ended}`);
    } finally {
      await touchCut(); // what was counted before the rows were gone
    }
    await remove(HOURLY, `${project} AND ${ended}`);
    // Below the floor no total is read any more. A purge leaves none.
    for (const table of [HOURLY_TOTALS, HOURLY_TOUCHED]) await remove(table, projectIds && to.getTime() >= now ? project : `${project} AND hour < ${floor}`);
    if (!projectIds) {
      await remove(HOURLY_KEYS, ended);
      await remove(HOURLY_SPLIT, `hour < ${traceHour(to.getTime())}`);
    } else if (to.getTime() >= now) {
      await remove(HOURLY_NEW, project);
      await remove(HOURLY_SPLIT, project);
    } else {
      await remove(HOURLY_SPLIT, `${project} AND hour < ${traceHour(to.getTime())}`);
    }
  }
}

class BacklogError extends Error {}
class MergingError extends Error {}
