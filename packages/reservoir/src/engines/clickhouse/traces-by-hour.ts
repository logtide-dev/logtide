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

import { randomUUID } from 'node:crypto';
import { QueryTimeoutError } from '../../core/errors.js';
import { toDateTime64 } from './query-translator.js';
import type { RepartitionRunner } from './repartition.js';

export const HOURLY = 'traces_hourly';
export const HOURLY_KEYS = 'traces_hourly_keys';
export const HOURLY_NEW = 'traces_hourly_new';
export const HOURLY_SPLIT = 'traces_hourly_split';
export const HOURLY_STATE = 'traces_hourly_state';
export const HOURLY_LOCK = 'traces_hourly_lock';

const HOUR_MS = 3_600_000;
/** The hour number of an instant. */
export const traceHour = (ms: number): number => Math.max(-(2 ** 31), Math.min(2 ** 31 - 1, Math.trunc(ms / HOUR_MS)));
const HOUR_SQL = `toInt32(intDiv(toUnixTimestamp64Milli(start_time), ${HOUR_MS}))`;
const HASH_SQL = 'sipHash64(project_id, trace_id)';
/** Order of arrival: the millisecond of the flush, then the row in it. Never 0. */
const SEQ_SQL = 'toUInt64(toUnixTimestamp64Milli(now64(3))) * 1000000 + least(rowNumberInAllBlocks(), 999999)';

// No partition key: one insert block may touch at most 100 partitions, and a
// flush carries the traces of every project, whatever their clock says.
const TABLES: Record<string, string> = {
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
      root_seq SimpleAggregateFunction(max, UInt64) CODEC(T64, ZSTD)
    ) ENGINE = AggregatingMergeTree ORDER BY (project_id, hour, trace_id)`,
  [HOURLY_KEYS]: `(key_hash UInt64, hour Int32, end_time SimpleAggregateFunction(max, DateTime64(3)))
    ENGINE = AggregatingMergeTree ORDER BY (key_hash, hour) SETTINGS index_granularity = 128`,
  [HOURLY_NEW]: '(project_id String, trace_id String) ENGINE = MergeTree ORDER BY (project_id, trace_id)',
  [HOURLY_SPLIT]: `(project_id String, hour Int32, trace_id String, first_hour SimpleAggregateFunction(min, Int32))
    ENGINE = AggregatingMergeTree ORDER BY (project_id, hour, trace_id)`,
  // ready: name is the id of the build, value the first complete hour.
  // floor: a delete reached the hours before value, of project name or of all ('*').
  // gap:   hour value of project name lacks rows.  audit: last block of traces checked.
  [HOURLY_STATE]: `(step String, name String, value Int64, at DateTime DEFAULT now(), slot Int64 DEFAULT if(step = 'gap', value, 0))
    ENGINE = ReplacingMergeTree(value) ORDER BY (step, name, slot)`,
};
const VIEWS: Record<string, string> = {
  [`${HOURLY}_mv`]: `TO ${HOURLY} AS SELECT project_id, ${HOUR_SQL} AS hour, trace_id, organization_id, service_name,
      root_service_name, root_operation_name, start_time, end_time, span_count, error, ${SEQ_SQL} AS seq,
      if(root_service_name IS NULL AND root_operation_name IS NULL, 0, seq) AS root_seq FROM traces`,
  [`${HOURLY_KEYS}_mv`]: `TO ${HOURLY_KEYS} AS SELECT ${HASH_SQL} AS key_hash, ${HOUR_SQL} AS hour, end_time FROM traces`,
  [`${HOURLY_NEW}_mv`]: `TO ${HOURLY_NEW} AS SELECT project_id, trace_id FROM traces`,
};
/** Left by unreleased versions of this file. Views first. */
const OBSOLETE = [
  'traces_by_hour_mv', 'trace_hours_mv', 'traces_arrived_mv', 'traces_by_hour_state', 'traces_by_hour_lock', 'traces_by_hour_snapshot',
  'traces_by_hour', 'trace_hours', 'traces_arrived', 'traces_split',
];

/** Records every hour of the traces that `source` selects (project_id, trace_id) and that have several. */
const recordSplitsSql = (source: string): string =>
  `INSERT INTO ${HOURLY_SPLIT} (project_id, hour, trace_id, first_hour)
   SELECT project_id, arrayJoin(hours), trace_id, arrayMin(hours)
   FROM (SELECT DISTINCT project_id, trace_id, ${HASH_SQL} AS h FROM (${source})) AS arrived
   INNER JOIN (
     SELECT key_hash AS h, groupUniqArray(hour) AS hours FROM ${HOURLY_KEYS}
     WHERE key_hash IN (SELECT ${HASH_SQL} FROM (${source})) GROUP BY h HAVING length(hours) > 1
   ) AS known USING (h) SETTINGS max_threads = 2`;

/**
 * The rows of `traces FINAL` whose merged start is inside the range bound as
 * p_from and p_to, read by hour. `projects` scopes the read to p_pids; `floor`
 * is the hour up to which a delete reached (TracesByHour.read gives it).
 */
export function tracesOfRangeSql(range: { from: Date; to: Date }, projects: boolean, queryParams: Record<string, unknown>, floor: number): string {
  queryParams.p_floor = floor;
  queryParams.p_from_hour = traceHour(range.from.getTime());
  queryParams.p_to_hour = traceHour(range.to.getTime());
  const project = projects ? 'project_id IN {p_pids:Array(String)}' : '1';
  const hours = 'hour >= {p_from_hour:Int32} AND hour <= {p_to_hour:Int32}';
  const started = (column: string) => `${column} >= {p_from:DateTime64(3)} AND ${column} <= {p_to:DateTime64(3)}`;
  const names = ['project_id', 'trace_id', 'organization_id', 'service_name', 'root_service_name', 'root_operation_name', 'start_time', 'end_time', 'span_count', 'error'];
  const split = `FROM ${HOURLY_SPLIT} WHERE ${project} AND ${hours}`;
  // Hashes compare much faster than ids. The first part leaves out exactly the
  // rows that the second one takes up, so equal hashes, or one trace id in two
  // projects, only move a trace from one to the other.
  const maybeSplit = `cityHash64(trace_id) IN (SELECT cityHash64(trace_id) ${split})`;
  return (
    `(SELECT ${names.map((n) => `t_${n} AS ${n}`).join(', ')}, toUInt32(greatest(0, dateDiff('millisecond', t_start_time, t_end_time))) AS duration_ms FROM (` +
    `SELECT ${names.map((n) => `${n} AS t_${n}`).join(', ')} FROM ${HOURLY} FINAL WHERE ${project} AND ${hours} AND ${started('start_time')}` +
    ` AND NOT (hour IN (SELECT hour ${split}) AND ${maybeSplit})` +
    // The other hours of a trace that starts in the range are later ones. One
    // that started before it, or before a delete, is not for here.
    ' UNION ALL SELECT project_id, trace_id, anyLast(organization_id), argMin(service_name, seq), argMax(root_service_name, root_seq),' +
    ' argMax(root_operation_name, root_seq), min(start_time) AS s, max(end_time), sum(span_count), max(error)' +
    ` FROM ${HOURLY} WHERE ${project} AND hour IN (SELECT hour FROM ${HOURLY_SPLIT} WHERE ${project} AND hour >= {p_from_hour:Int32} AND ${maybeSplit}) AND ${maybeSplit}` +
    ` GROUP BY project_id, trace_id HAVING ${started('s')} AND (project_id, trace_id) NOT IN` +
    ` (SELECT project_id, trace_id ${split} AND (first_hour < {p_from_hour:Int32} OR first_hour < {p_floor:Int64}))` +
    // Started before the delete: which of its partials are left depends on what
    // was merged at that moment, and only `traces` knows. Few, so by key.
    ` UNION ALL SELECT ${names.join(', ')} FROM traces FINAL WHERE ${project} AND ${started('start_time')} AND (project_id, trace_id) IN` +
    ` (SELECT project_id, trace_id ${split} AND first_hour < {p_floor:Int64})))`
  );
}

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
  /** The tables of one insert are committed one after the other: wait this long before trusting a part to be everywhere. */
  graceMs?: number;
  /** How long a read waits for settle() before it reads `traces`. */
  readWaitMs?: number;
  /** Reads by hour when that reads less than this share of the rows `traces` would; Infinity always does. */
  rowShare?: number;
  /** How long a delete waits for one statement before it fails. The server goes on with it. */
  deleteWaitMs?: number;
  /** How long the nightly check may take. */
  verifyMs?: number;
  /** With more unseen keys than this the tables start again. */
  maxBacklog?: number;
  /** First complete hour of a build (test seam); default the hour after it. */
  firstHour?: number;
  log?: (message: string) => void;
}

const DEFAULTS = {
  build: true, passMs: 5_000, auditMs: 60_000, settleMs: 30_000, staleMs: 15 * 60_000, retryMs: 60_000, graceMs: 2_000,
  readWaitMs: 1_000, rowShare: 0.5, maxBacklog: 20_000_000, deleteWaitMs: 2 * 60_000, verifyMs: 10 * 60_000,
};
/** For tests on a new database: ready at once, for any range, however little it holds. */
export const TRACES_ALWAYS_BY_HOUR: TracesByHourOptions = { settleMs: 0, firstHour: -(2 ** 31), rowShare: Infinity, readWaitMs: 10_000, passMs: 200 };
/** Keys handled by one statement; parts of traces larger than 10 times this are left to verify(). */
const BATCH_ROWS = 500_000;
const MAX_GAPS = 10_000;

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

interface Part { name: string; rows: number; lo: number; hi: number; ageMs: number }
type Range = { from: Date; to: Date; projectIds?: string[] };

/** The by-hour tables of one database, as one process sees them. */
export class TracesByHour {
  private readonly o: typeof DEFAULTS & TracesByHourOptions;
  private stopped = false;
  private running: Promise<void> | null = null;
  private next: Promise<void> | null = null;
  private failures = 0;
  private buildNotBefore = 0;
  private lastMessage = '';

  /** `run` serves the reads, `long` (no time limit) the rest. */
  constructor(private readonly run: RepartitionRunner, private readonly long: RepartitionRunner = run, options: TracesByHourOptions = {}) {
    this.o = { ...DEFAULTS, ...options };
  }

  stop(): void {
    this.stopped = true;
  }

  private log(message: string): void {
    if (message === this.lastMessage) return; // a retry that fails the same way
    this.lastMessage = message;
    (this.o.log ?? ((m: string) => console.warn(m)))(`[ClickHouse] ${message}`);
  }

  private async exists(table: string): Promise<boolean> {
    return (await this.long.rows('SELECT 1 AS one FROM system.tables WHERE database = currentDatabase() AND name = {table:String}', { table })).length > 0;
  }

  private async parts(table: string): Promise<Part[]> {
    const rows = await this.long.rows<Record<keyof Part, string | number>>(
      `SELECT name, rows, min_block_number AS lo, max_block_number AS hi, 1000 * dateDiff('second', modification_time, now()) AS ageMs
       FROM system.parts WHERE database = currentDatabase() AND table = {table:String} AND active ORDER BY lo`, { table },
    );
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
   */
  async read<T>(range: Range, query: (floor: number | null) => Promise<T>): Promise<T> {
    try {
      const state = await this.usable(range);
      if (state && (await this.narrows(range)) && (await this.settled())) {
        const result = await query(state.floor);
        // Emptied, deleted from or found incomplete meanwhile: do not trust it.
        const after = await this.usable(range);
        if (after?.id === state.id && after.floor === state.floor) return result;
      }
    } catch (err) {
      if (err instanceof QueryTimeoutError) throw err;
      if (!/UNKNOWN_TABLE|does not exist/i.test(errorText(err))) this.log(`Reading the whole traces table instead of by hour: ${errorText(err)}`);
    }
    return query(null);
  }

  /** Whether the tables are in use at all. */
  async ready(): Promise<boolean> {
    return (await this.exists(HOURLY_STATE)) && (await this.long.rows(`SELECT 1 AS one FROM ${HOURLY_STATE} WHERE step = 'ready'`)).length > 0;
  }

  /** The build and the floor when every hour of the range is complete for the projects. Asked each time: any process may change it. */
  private async usable({ from, to, projectIds }: Range): Promise<{ id: string; floor: number } | null> {
    const mine = projectIds ? 'name IN {pids:Array(String)}' : '1';
    const [row] = await this.run.rows<{ id: string; first: string; floor: string; gaps: string }>(
      `SELECT anyIf(name, step = 'ready') AS id, anyIf(value, step = 'ready') AS first,
         maxIf(value, step = 'floor' AND (name = '*' OR ${mine})) AS floor,
         countIf(step = 'gap' AND ${mine} AND value >= {a:Int32} AND value <= {b:Int32}) AS gaps
       FROM ${HOURLY_STATE} WHERE step != 'audit'`,
      { pids: projectIds ?? [], a: traceHour(from.getTime()), b: traceHour(to.getTime()) },
    );
    const [hour, floor] = [traceHour(from.getTime()), Number(row.floor)];
    return row.id !== '' && hour >= Number(row.first) && hour >= floor && Number(row.gaps) === 0 ? { id: row.id, floor } : null;
  }

  /** Whether the range reads much less by hour than `traces` does, by the row counts of the two primary indexes. */
  private async narrows({ from, to, projectIds }: Range): Promise<boolean> {
    if (this.o.rowShare === Infinity) return true;
    const project = projectIds ? 'project_id IN {pids:Array(String)}' : '1';
    const estimate = (table: string, where: string) => `(SELECT sum(rows) FROM (EXPLAIN ESTIMATE SELECT count() FROM ${table} WHERE ${where}))`;
    const [row] = await this.run.rows<{ hourly: string | number; whole: string | number }>(
      `SELECT ${estimate(HOURLY, `${project} AND hour >= {a:Int32} AND hour <= {b:Int32}`)} AS hourly, ${estimate('traces', project)} AS whole`,
      { pids: projectIds ?? [], a: traceHour(from.getTime()), b: traceHour(to.getTime()) },
    );
    return Number(row.hourly) < Number(row.whole) * this.o.rowShare;
  }

  /** False when settle() takes too long. */
  private async settled(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), this.o.readWaitMs); });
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
   * Records the hours of every split trace that arrived before the call. Reads
   * only key hashes, so it costs what arrived. Callers that wait share one run:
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
    for (let round = 0; todo.length > 0; round++) {
      if (round === 10) throw new Error('the new traces keep being merged');
      if (todo.reduce((sum, p) => sum + p.rows, 0) > this.o.maxBacklog) throw new BacklogError('too many traces were not looked at');
      await this.recordSplits(HOURLY_NEW, todo);
      const active = new Set((await this.parts(HOURLY_NEW)).map((p) => p.name));
      for (const p of todo.filter((t) => active.has(t.name))) {
        handled.add(p.name);
        if (p.ageMs > this.o.graceMs) await this.long.command(`ALTER TABLE ${HOURLY_NEW} DROP PART '${p.name}'`).catch(() => undefined);
      }
      // A part that was merged meanwhile may not have been read: its rows are in a new one.
      todo = todo.every((p) => active.has(p.name)) ? [] : (await this.parts(HOURLY_NEW)).filter((p) => !handled.has(p.name));
    }
  }

  private async recordSplits(table: string, parts: Part[]): Promise<void> {
    for (let i = 0; i < parts.length;) {
      const names = [parts[i].name];
      for (let rows = parts[i++].rows; i < parts.length && rows + parts[i].rows <= BATCH_ROWS; i++) {
        rows += parts[i].rows;
        names.push(parts[i].name);
      }
      await this.long.command(recordSplitsSql(`SELECT project_id, trace_id FROM ${table} WHERE _part IN {names:Array(String)}`), { names });
    }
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
      if (this.o.build) await this.tryBuild();
      return;
    }
    try {
      await this.settle();
      await this.audit(Number(ready.value));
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
    if (!(await this.lock(id))) return false;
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
      if (Number(held.ms) <= this.o.staleMs) return false;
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
    const parts = fresh.filter((p) => !young.includes(p) && p.rows <= 10 * BATCH_ROWS);
    for (const p of parts) await this.auditPart(p, first);
    await this.mark('audit', [''], Math.max(block, Math.min(top, ...young.map((p) => p.lo - 1))));
  }

  private async auditPart(part: Part, first: number): Promise<void> {
    await this.recordSplits('traces', [part]); // in case the keys did not reach traces_hourly_new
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

  private async check(signal: AbortSignal): Promise<void> {
    if (!(await this.exists(HOURLY_STATE))) return;
    const state = await this.long.rows<{ step: string; name: string; value: string }>(`SELECT step, name, value FROM ${HOURLY_STATE} FINAL WHERE step IN ('ready', 'floor')`, {}, signal);
    const ready = state.find((s) => s.step === 'ready');
    if (!ready) return;
    const floors = new Map(state.filter((s) => s.step === 'floor').map((s) => [s.name, Number(s.value)]));
    const orphans = async () => (await this.long.rows<{ p: string }>(
      `SELECT DISTINCT project_id AS p FROM (SELECT DISTINCT project_id FROM ${HOURLY} UNION ALL SELECT DISTINCT project_id FROM ${HOURLY_SPLIT})
       WHERE project_id NOT IN (SELECT DISTINCT project_id FROM traces) SETTINGS max_threads = 2`, {}, signal,
    )).map((r) => r.p);
    const differing = async () => {
      await this.settle();
      const from = new Date(Math.max(0, Number(ready.value) * HOUR_MS));
      const to = new Date(Math.trunc(Date.now() / HOUR_MS) * HOUR_MS - HOUR_MS - 1);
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
      for (const table of [HOURLY, HOURLY_NEW, HOURLY_SPLIT]) {
        await this.long.command(`DELETE FROM ${table} WHERE project_id IN {gone:Array(String)}`, { gone: still.slice(i, i + 500) }, signal);
      }
    }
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
      await within(this.o.deleteWaitMs, `The delete on ${table} did not finish in time; ClickHouse goes on with it, check its free disk space and its merges`,
        (signal) => this.long.command(`DELETE FROM ${table} WHERE ${where}`, params, signal));
    };
    const now = Date.now();
    if (await this.exists(HOURLY_STATE)) {
      await this.mark('floor', projectIds ?? ['*'], traceHour(Math.min(to.getTime(), now)) + 1);
    }
    await remove('traces', `${project} AND ${ended}`);
    await remove(HOURLY, `${project} AND ${ended}`);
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
