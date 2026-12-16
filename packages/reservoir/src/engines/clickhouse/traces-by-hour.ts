// ============================================================================
// ClickHouse: trace summaries by start hour, for reads over a time range
// ============================================================================
// The traces table is sorted by (project_id, trace_id): a key lookup is cheap,
// but a time range reads the whole retained history, and trace ids are random,
// so looking up the traces of a range by key reads nearly every granule too.
// The range reads therefore go to a second table. `traces` stays the only
// table anyone writes to, and the source of truth; materialized views fill:
//
//   traces_by_hour   the same partial summaries, sorted by (project, hour of
//                    the partial's start, trace). FINAL merges the partials of
//                    one trace that start in the same hour, which for nearly
//                    every trace is all of them.
//   trace_hours      first and last hour of every trace by key hash, in small
//                    granules: tells whether a trace has partials in several
//                    hours without reading `traces`.
//   traces_arrived   the keys of the partials not looked at yet.
//   traces_split     a merged copy, taken from `traces`, of each trace with
//                    partials in several hours (about 0.1% of them). Those are
//                    left out of traces_by_hour and read from here.
//
// settle() turns traces_arrived into traces_split, before each range read and
// now and then while writing. It is idempotent, so any number of processes can
// run it, and a part of traces_arrived is dropped only after it was handled.
//
// A range over most of the stored history saves nothing here, so it still reads
// `traces` (narrows).
//
// Filling the tables of an existing install (build) never blocks or changes
// `traces`: the views take the partials from a cut instant on, a snapshot of
// `traces` (hard links, no copy) gives those before it, and the reads stay on
// `traces` until everything is in place. Every step can be repeated: copied
// summaries go to `base_spans`, merged with max, so the same row twice counts
// once. A process of an older version only writes to `traces`, which is enough.

import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { RepartitionRunner } from './repartition.js';

export const TRACES_BY_HOUR = 'traces_by_hour';
export const TRACE_HOURS = 'trace_hours';
export const TRACES_ARRIVED = 'traces_arrived';
export const TRACES_SPLIT = 'traces_split';
export const TRACES_BY_HOUR_STATE = 'traces_by_hour_state';
export const TRACES_BY_HOUR_LOCK = 'traces_by_hour_lock';
export const TRACES_SNAPSHOT = 'traces_by_hour_snapshot';

/** Every table this file owns. */
export const TRACES_BY_HOUR_TABLES = [
  TRACES_BY_HOUR, TRACE_HOURS, TRACES_ARRIVED, TRACES_SPLIT, TRACES_BY_HOUR_STATE, TRACES_BY_HOUR_LOCK, TRACES_SNAPSHOT,
] as const;
const VIEWS = [`${TRACES_BY_HOUR}_mv`, `${TRACE_HOURS}_mv`, `${TRACES_ARRIVED}_mv`];

const HOUR_MS = 3_600_000;
const HOUR_SQL = `toInt32(intDiv(toUnixTimestamp64Milli(start_time), ${HOUR_MS}))`;
const KEY_HASH_SQL = 'sipHash64(project_id, trace_id)';
/** Month of an hour number; only needs to be the same for the same hour. */
const MONTH_OF_HOUR = (hour: string): string => `toYYYYMM(toDateTime(${hour} * 3600, 'UTC'))`;

/** The hour number of an instant, as HOUR_SQL computes it. */
export function traceHour(ms: number): number {
  return Math.max(-2_147_483_648, Math.min(2_147_483_647, Math.trunc(ms / HOUR_MS)));
}

const TABLE_DDL: Record<string, string> = {
  [TRACES_BY_HOUR]: `(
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
      base_spans SimpleAggregateFunction(max, UInt64),
      error SimpleAggregateFunction(max, UInt8)
    ) ENGINE = AggregatingMergeTree PARTITION BY ${MONTH_OF_HOUR('hour')} ORDER BY (project_id, hour, trace_id)`,
  [TRACE_HOURS]: `(
      key_hash UInt64,
      first_hour SimpleAggregateFunction(min, Int32),
      last_hour SimpleAggregateFunction(max, Int32),
      end_time SimpleAggregateFunction(max, DateTime64(3))
    ) ENGINE = AggregatingMergeTree ORDER BY key_hash SETTINGS index_granularity = 128`,
  [TRACES_ARRIVED]: `(project_id String, trace_id String) ENGINE = MergeTree ORDER BY (project_id, trace_id)`,
  [TRACES_SPLIT]: `(
      project_id String,
      trace_id String,
      organization_id Nullable(String),
      service_name LowCardinality(String),
      root_service_name Nullable(String),
      root_operation_name Nullable(String),
      start_time DateTime64(3),
      end_time DateTime64(3),
      span_count UInt64,
      error UInt8
    ) ENGINE = ReplacingMergeTree(span_count) ORDER BY (project_id, trace_id)`,
  [TRACES_BY_HOUR_STATE]: `(step String, value String, at DateTime64(3)) ENGINE = MergeTree ORDER BY (step, at)`,
};

const SUMMARY = 'organization_id, service_name, root_service_name, root_operation_name, start_time, end_time';

/** Views on inserts into `traces`; `cut` (epoch seconds) leaves earlier partials to the copy. */
function viewDdl(cut: number | null): string[] {
  const where = cut === null ? '' : ` WHERE updated_at >= toDateTime(${cut})`;
  const view = (target: string, columns: string): string =>
    `CREATE MATERIALIZED VIEW IF NOT EXISTS ${target}_mv TO ${target} AS SELECT ${columns} FROM traces${where}`;
  return [
    view(TRACES_BY_HOUR, `project_id, ${HOUR_SQL} AS hour, trace_id, ${SUMMARY}, span_count, toUInt64(0) AS base_spans, error`),
    view(TRACE_HOURS, `${KEY_HASH_SQL} AS key_hash, ${HOUR_SQL} AS first_hour, ${HOUR_SQL} AS last_hour, end_time`),
    view(TRACES_ARRIVED, 'project_id, trace_id'),
  ];
}

/**
 * Copies the current merged summary of the traces whose (project_id, trace_id)
 * `keys` selects. A trace only gains spans, so of two copies the one with more
 * spans is the newer, whatever order concurrent copies land in (and whatever
 * the clock does).
 */
function copySplitSql(keys: string): string {
  return `INSERT INTO ${TRACES_SPLIT} (project_id, trace_id, ${SUMMARY}, span_count, error)
    SELECT project_id, trace_id, ${SUMMARY}, span_count, error
    FROM traces FINAL WHERE (project_id, trace_id) IN (${keys})`;
}

const ARRIVED_KEYS = `SELECT project_id, trace_id FROM ${TRACES_ARRIVED}`;
/** Arrived traces with partials in several hours, or already read from their merged copy. */
const ARRIVED_SPLIT_KEYS =
  `${ARRIVED_KEYS} WHERE ${KEY_HASH_SQL} IN (` +
  `SELECT key_hash FROM ${TRACE_HOURS} WHERE key_hash IN (SELECT ${KEY_HASH_SQL} FROM ${TRACES_ARRIVED})` +
  ` GROUP BY key_hash HAVING min(first_hour) < max(last_hour))` +
  ` OR (project_id, trace_id) IN (SELECT project_id, trace_id FROM ${TRACES_SPLIT} WHERE (project_id, trace_id) IN (${ARRIVED_KEYS}))`;

/**
 * The rows of `traces FINAL` whose merged start is inside the range bound as
 * p_from and p_to, read by hour: the source of every range read once the
 * tables are complete. Binds p_from_hour and p_to_hour; `projects` scopes the
 * read to the projects bound as p_pids.
 */
export function tracesOfRangeSql(range: { from: Date; to: Date }, projects: boolean, queryParams: Record<string, unknown>): string {
  queryParams.p_from_hour = traceHour(range.from.getTime());
  queryParams.p_to_hour = traceHour(range.to.getTime());
  const project = projects ? 'project_id IN {p_pids:Array(String)}' : '1';
  const started = 'start_time >= {p_from:DateTime64(3)} AND start_time <= {p_to:DateTime64(3)}';
  const columns = `project_id, trace_id, ${SUMMARY}`;
  return (
    `(SELECT ${columns}, spans AS span_count, error,` +
    ` toUInt32(greatest(0, dateDiff('millisecond', start_time, end_time))) AS duration_ms FROM (` +
    `SELECT ${columns}, span_count + base_spans AS spans, error FROM ${TRACES_BY_HOUR} FINAL` +
    ` WHERE ${project} AND hour >= {p_from_hour:Int32} AND hour <= {p_to_hour:Int32} AND ${started}` +
    ` AND (project_id, trace_id) NOT IN (SELECT project_id, trace_id FROM ${TRACES_SPLIT} WHERE ${project})` +
    ` UNION ALL SELECT ${columns}, span_count AS spans, error FROM ${TRACES_SPLIT} FINAL WHERE ${project} AND ${started}))`
  );
}

export interface TracesByHourOptions {
  heartbeatMs?: number;
  /** A lock whose heartbeat is older than this belongs to a dead process. */
  staleMs?: number;
  /** How far ahead the cut is: the views must exist in every insert that starts after it. */
  cutDelayMs?: number;
  /** Wait after the cut, so inserts that started before it are in the snapshot. */
  settleMs?: number;
  /** Pause between two attempts, and between two looks at another process's progress. */
  retryMs?: number;
  /** An arrived part is done once it was handled at this age (its insert has reached every table). */
  arrivedGraceMs?: number;
  /** A range over at least this share of the stored hours reads `traces`; Infinity never does. */
  historyShare?: number;
  /** Free space needed, as a multiple of the traces table size on disk. */
  freeSpaceFactor?: number;
  log?: (message: string) => void;
  /** Test seam: runs after each named step of the build. */
  afterStep?: (step: string) => Promise<void>;
}

const DEFAULTS = {
  heartbeatMs: 5_000, staleMs: 60_000, cutDelayMs: 30_000, settleMs: 30_000, retryMs: 60_000, arrivedGraceMs: 5_000, historyShare: 0.5, freeSpaceFactor: 2.5,
};
/** While only writes happen, traces_arrived is handled at most this often. */
const WRITE_SETTLE_MS = 30_000;
/** How long the first and last stored hour are reused; they only pick between two exact reads. */
const HISTORY_TTL_MS = 60_000;

// One month at a time in blocks of about 64 MiB, so the copy stays small in
// memory and makes few parts (see traces-table.ts).
const COPY_SETTINGS = 'max_threads = 2, max_block_size = 8192, min_insert_block_size_rows = 1048576, min_insert_block_size_bytes = 67108864';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const errorText = (err: unknown) => String((err as Error)?.message ?? err);

/** The by-hour tables of one database, as one process sees them. */
export class TracesByHour {
  private readonly o: typeof DEFAULTS & TracesByHourOptions;
  private readonly owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`.replace(/[^A-Za-z0-9._:-]/g, '_');
  private complete = false;
  private stopped = false;
  private settling: Promise<void> = Promise.resolve();
  private lastSettle = 0;
  private lastMessage = '';
  private history: { first: number; last: number; at: number } | null = null;

  /** `run` serves settle() and the state checks; build() gets its own, without time limits. */
  constructor(private readonly run: RepartitionRunner, options: TracesByHourOptions = {}) {
    this.o = { ...DEFAULTS, ...options };
  }

  /** True once the range reads can use the by-hour tables. */
  get ready(): boolean {
    return this.complete;
  }

  /**
   * Whether reading [from, to] by hour is cheaper than `traces`: not when the
   * range holds most of the stored hours, because leaving the split traces out
   * row by row costs more than it saves then. min and max come from the part
   * metadata.
   */
  async narrows(from: Date, to: Date): Promise<boolean> {
    if (this.o.historyShare === Infinity) return true;
    if (!this.history || Date.now() - this.history.at > HISTORY_TTL_MS) {
      const [row] = await this.run.rows<{ a: number; b: number }>(`SELECT min(hour) AS a, max(hour) AS b FROM ${TRACES_BY_HOUR}`);
      this.history = { first: Number(row.a), last: Number(row.b), at: Date.now() };
    }
    const { first, last } = this.history;
    const hours = Math.min(last, traceHour(to.getTime())) - Math.max(first, traceHour(from.getTime())) + 1;
    return hours < (last - first + 1) * this.o.historyShare;
  }

  stop(): void {
    this.stopped = true;
  }

  private log(message: string): void {
    if (message === this.lastMessage) return; // a retry that fails the same way
    this.lastMessage = message;
    (this.o.log ?? ((m: string) => console.warn(m)))(`[ClickHouse] ${message}`);
  }

  // --------------------------------------------------------------------------
  // State and lock
  // --------------------------------------------------------------------------

  private async exists(run: RepartitionRunner, table: string): Promise<boolean> {
    const rows = await run.rows('SELECT 1 AS one FROM system.tables WHERE database = currentDatabase() AND name = {name:String}', { name: table });
    return rows.length > 0;
  }

  private async steps(run: RepartitionRunner): Promise<Map<string, string>> {
    if (!(await this.exists(run, TRACES_BY_HOUR_STATE))) return new Map();
    const rows = await run.rows<{ step: string; value: string }>(`SELECT step, argMax(value, at) AS value FROM ${TRACES_BY_HOUR_STATE} GROUP BY step`);
    return new Map(rows.map((r) => [r.step, r.value]));
  }

  private async mark(run: RepartitionRunner, step: string, value = ''): Promise<void> {
    await run.command(`INSERT INTO ${TRACES_BY_HOUR_STATE} (step, value, at) SELECT {step:String}, {value:String}, now64(3)`, { step, value });
    await this.o.afterStep?.(step);
  }

  /** True while the tables are being filled, by any process: rows deleted from `traces` now would come back with the copy. */
  async building(): Promise<boolean> {
    if (await this.exists(this.run, TRACES_BY_HOUR_LOCK)) return true;
    const done = await this.steps(this.run);
    return done.has('cut') && !done.has('ready');
  }

  /** Looks again whether another process completed the tables. */
  async refresh(run: RepartitionRunner = this.run): Promise<boolean> {
    if (!this.complete) this.complete = (await this.steps(run)).has('ready');
    return this.complete;
  }

  private beat(run: RepartitionRunner): Promise<void> {
    return run.command(`INSERT INTO ${TRACES_BY_HOUR_LOCK} (owner, beat_at) SELECT {owner:String}, now64(3)`, { owner: this.owner });
  }

  /** Takes the lock, also from a holder whose heartbeat stopped. */
  private async acquire(run: RepartitionRunner): Promise<boolean> {
    if (await this.exists(run, TRACES_BY_HOUR_LOCK)) {
      const [age] = await run.rows<{ ms: string | number }>(
        `SELECT dateDiff('millisecond', greatest((SELECT max(beat_at) FROM ${TRACES_BY_HOUR_LOCK}), toDateTime64(metadata_modification_time, 3)), now64(3)) AS ms
         FROM system.tables WHERE database = currentDatabase() AND name = {name:String}`,
        { name: TRACES_BY_HOUR_LOCK },
      ).catch(() => []);
      if (!age || Number(age.ms) <= this.o.staleMs) return false;
      await run.command(`DROP TABLE IF EXISTS ${TRACES_BY_HOUR_LOCK} SYNC`);
    }
    try {
      await run.command(`CREATE TABLE ${TRACES_BY_HOUR_LOCK} (owner String, beat_at DateTime64(3)) ENGINE = MergeTree ORDER BY beat_at`);
    } catch (err) {
      if (/already exists/i.test(errorText(err))) return false;
      throw err;
    }
    await this.beat(run);
    return true;
  }

  /** Two processes can take over the same dead lock: the first owner in the table keeps it. */
  private async assertOwner(run: RepartitionRunner): Promise<void> {
    const [row] = await run.rows<{ owner: string }>(`SELECT argMin(owner, beat_at) AS owner FROM ${TRACES_BY_HOUR_LOCK}`);
    if (row?.owner !== this.owner) throw new Error('another process took over the by-hour trace tables');
  }

  // --------------------------------------------------------------------------
  // Build
  // --------------------------------------------------------------------------

  /** Drops the views first: a view without its target would fail the inserts into `traces`. */
  private async dropTables(run: RepartitionRunner, tables: readonly string[]): Promise<void> {
    for (const view of VIEWS) await run.command(`DROP VIEW IF EXISTS ${view} SYNC`);
    for (const table of tables) await run.command(`DROP TABLE IF EXISTS ${table} SYNC`);
  }

  /** Removes everything this file created; the reads go back to `traces`. */
  async remove(run: RepartitionRunner = this.run): Promise<void> {
    this.complete = false;
    await this.dropTables(run, TRACES_BY_HOUR_TABLES);
  }

  private async createTables(run: RepartitionRunner): Promise<void> {
    for (const [name, ddl] of Object.entries(TABLE_DDL)) await run.command(`CREATE TABLE IF NOT EXISTS ${name} ${ddl}`);
  }

  /**
   * Creates the traces table (`createTraces`) together with the by-hour tables
   * when the database has none yet, so a new install never needs the copy. On
   * an existing one it only runs `createTraces` and looks at the state.
   */
  async initialize(createTraces: () => Promise<void>): Promise<void> {
    const fresh = !(await this.exists(this.run, 'traces')) && (await this.acquire(this.run));
    if (fresh) {
      try {
        // Leftovers without a traces table belong to a dropped one.
        await this.dropTables(this.run, TRACES_BY_HOUR_TABLES.filter((t) => t !== TRACES_BY_HOUR_LOCK));
        await this.createTables(this.run);
        await this.mark(this.run, 'fresh');
        await createTraces();
        for (const ddl of viewDdl(null)) await this.run.command(ddl);
        // An older process may have created and written the table meanwhile.
        const [any] = await this.run.rows('SELECT 1 AS one FROM traces LIMIT 1');
        if (any) await this.dropTables(this.run, [TRACES_BY_HOUR_STATE]);
        else await this.mark(this.run, 'ready');
      } finally {
        await this.run.command(`DROP TABLE IF EXISTS ${TRACES_BY_HOUR_LOCK} SYNC`);
      }
    } else {
      await createTraces();
      // Another process is creating a new install: its views must exist before this one writes.
      for (let waited = 0; waited < this.o.staleMs && !(await this.refresh()); waited += 50) {
        if (!(await this.building()) || !(await this.steps(this.run)).has('fresh')) break;
        await sleep(50);
      }
    }
    await this.refresh();
  }

  /**
   * Builds the tables if they are not complete and retries until they are, by
   * this process or another one. Never rejects; the reads use `traces`
   * meanwhile. `open` gives a runner without time limits for one attempt.
   */
  async buildInBackground(open: () => { run: RepartitionRunner; close: () => Promise<void> }): Promise<void> {
    while (!this.stopped && !this.complete) {
      const { run, close } = open();
      try {
        if (await this.build(run)) return;
      } catch (err) {
        if (!this.stopped) this.log(`Building the by-hour trace tables stopped, it resumes by itself: ${errorText(err)}`);
      } finally {
        await close().catch(() => undefined);
      }
      for (let waited = 0; waited < this.o.retryMs && !this.stopped; waited += 250) {
        await new Promise((resolve) => { setTimeout(resolve, Math.min(250, this.o.retryMs)).unref(); });
      }
    }
  }

  private async serverNow(run: RepartitionRunner): Promise<number> {
    const [row] = await run.rows<{ ms: string | number }>('SELECT toUnixTimestamp64Milli(now64(3)) AS ms');
    return Number(row.ms);
  }

  private async enoughSpace(run: RepartitionRunner): Promise<boolean> {
    const [size] = await run.rows<{ b: string | number; free: string | number }>(
      `SELECT sum(bytes_on_disk) AS b, (SELECT min(free_space) FROM system.disks WHERE name IN (
         SELECT DISTINCT disk_name FROM system.parts WHERE database = currentDatabase() AND table = 'traces' AND active)) AS free
       FROM system.parts WHERE database = currentDatabase() AND table = 'traces' AND active`,
    );
    const need = Number(size?.b ?? 0) * this.o.freeSpaceFactor;
    if (need === 0 || Number(size.free) >= need) return true;
    const gib = (n: number) => (n / 2 ** 30).toFixed(1);
    this.log(
      `Not building the by-hour trace tables yet: they need about ${gib(need)} GiB free, the disk has ${gib(Number(size.free))} GiB. ` +
      'Trace lists keep reading the whole traces table until there is room.',
    );
    return false;
  }

  /**
   * One attempt at filling the tables of an existing install. Returns true
   * when they are complete, false when another process is at it or the disk is
   * too small. An attempt that stops keeps its lock, so a later one continues.
   */
  async build(run: RepartitionRunner): Promise<boolean> {
    if (await this.refresh(run)) return true;
    if (!(await this.acquire(run))) return false;
    const timer = setInterval(() => { this.beat(run).catch(() => undefined); }, this.o.heartbeatMs);
    let release = false;
    /** Between two steps: stop with the process, and never work next to another builder. */
    const check = async () => {
      if (this.stopped) throw new Error('the process is stopping');
      await this.assertOwner(run);
    };
    try {
      await check();
      if (await this.refresh(run)) { release = true; return true; }
      let done = await this.steps(run);

      if (!done.has('cut')) {
        // Nothing read from an attempt that died this early: start over.
        await this.dropTables(run, TRACES_BY_HOUR_TABLES.filter((t) => t !== TRACES_BY_HOUR_LOCK));
        if (!(await this.enoughSpace(run))) { release = true; return false; }
        await this.createTables(run);
        const cut = Math.ceil(((await this.serverNow(run)) + this.o.cutDelayMs) / 1000);
        for (const ddl of viewDdl(cut)) await run.command(ddl);
        if ((await this.serverNow(run)) >= cut * 1000) throw new Error('the views were created too slowly');
        this.log('Building the by-hour trace tables in the background (one-time, 1.9.0); traces stay readable and writable');
        await this.mark(run, 'cut', String(cut));
        done = await this.steps(run);
      }
      const cut = Number(done.get('cut'));

      if (!done.has('snapshot')) {
        for (;;) {
          await check();
          const left = cut * 1000 + this.o.settleMs - (await this.serverNow(run));
          // A delete still running would be missing from the snapshot.
          const deleting = await run.rows(
            "SELECT 1 AS one FROM system.mutations WHERE database = currentDatabase() AND table = 'traces' AND NOT is_done AND latest_fail_reason = '' LIMIT 1",
          );
          if (left <= 0 && deleting.length === 0) break;
          await sleep(Math.max(50, Math.min(left, 1_000)));
        }
        await run.command(`DROP TABLE IF EXISTS ${TRACES_SNAPSHOT} SYNC`);
        await run.command(`CREATE TABLE ${TRACES_SNAPSHOT} AS traces`);
        await run.command(`ALTER TABLE ${TRACES_SNAPSHOT} ATTACH PARTITION ID 'all' FROM traces`);
        await this.mark(run, 'snapshot');
      }

      // A trace written before the cut only is copied as one row. One with a
      // partial after the cut may be merged with it already, and the view has
      // that partial: those get a merged copy below instead.
      const month = MONTH_OF_HOUR(HOUR_SQL);
      const months = (await run.rows<{ m: string | number }>(`SELECT DISTINCT ${month} AS m FROM ${TRACES_SNAPSHOT} ORDER BY m DESC`)).map((r) => Number(r.m));
      for (const m of months) {
        if (done.has(`month ${m}`)) continue;
        await check();
        const from = `FROM ${TRACES_SNAPSHOT} FINAL WHERE updated_at < toDateTime(${cut}) AND ${month} = ${m} SETTINGS ${COPY_SETTINGS}`;
        await run.command(
          `INSERT INTO ${TRACES_BY_HOUR} (project_id, hour, trace_id, ${SUMMARY}, span_count, base_spans, error)
           SELECT project_id, ${HOUR_SQL}, trace_id, ${SUMMARY}, 0, span_count, error ${from}`,
        );
        await run.command(
          `INSERT INTO ${TRACE_HOURS} (key_hash, first_hour, last_hour, end_time) SELECT ${KEY_HASH_SQL}, ${HOUR_SQL}, ${HOUR_SQL}, end_time ${from}`,
        );
        await this.mark(run, `month ${m}`);
      }

      await check();
      await run.command(copySplitSql(`SELECT project_id, trace_id FROM ${TRACES_SNAPSHOT} FINAL WHERE updated_at >= toDateTime(${cut})`));
      await this.mark(run, 'split');
      await check();
      await this.mark(run, 'ready');
      release = true;
      this.complete = true;
      await run.command(`DROP TABLE IF EXISTS ${TRACES_SNAPSHOT} SYNC`);
      this.log('The by-hour trace tables are complete; trace lists now read only their time range');
      return true;
    } finally {
      clearInterval(timer);
      if (release) await run.command(`DROP TABLE IF EXISTS ${TRACES_BY_HOUR_LOCK} SYNC`).catch(() => undefined);
    }
  }

  // --------------------------------------------------------------------------
  // Settle
  // --------------------------------------------------------------------------

  /**
   * Takes the merged copy of every newly arrived trace that needs one. A range
   * read awaits it first. Runs one at a time: a read that waited for another
   * one looks again and normally finds nothing left.
   */
  settle(): Promise<void> {
    const next = this.settling.catch(() => undefined).then(() => this.settleArrived());
    this.settling = next.catch(() => undefined);
    return next;
  }

  /** settle() for the write path: not awaited, at most every WRITE_SETTLE_MS. */
  settleAfterWrite(): void {
    if (!this.complete || Date.now() - this.lastSettle < WRITE_SETTLE_MS) return;
    this.lastSettle = Date.now();
    this.settle().catch((err) => this.log(`Could not settle the by-hour trace tables: ${errorText(err)}`));
  }

  private async settleArrived(): Promise<void> {
    const parts = await this.run.rows<{ name: string; age: string | number }>(
      `SELECT name, dateDiff('millisecond', toDateTime64(modification_time, 3), now64(3)) AS age FROM system.parts
       WHERE database = currentDatabase() AND table = {t:String} AND active`,
      { t: TRACES_ARRIVED },
    );
    if (parts.length === 0) return;
    this.lastSettle = Date.now();
    await this.run.command(copySplitSql(ARRIVED_SPLIT_KEYS));
    // The tables of one insert are committed one after the other, so a young
    // part is handled again by the next call. modification_time is in seconds.
    const old = parts.filter((p) => Number(p.age) >= this.o.arrivedGraceMs + 1_000 && /^[A-Za-z0-9_-]+$/.test(p.name));
    for (const { name } of old) {
      // Merged or dropped by another process meanwhile: nothing to do here.
      await this.run.command(`ALTER TABLE ${TRACES_ARRIVED} DROP PART '${name}'`).catch(() => undefined);
    }
  }
}
