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
//                    one trace that start in the same hour.
//   trace_hours      first and last hour of every trace by key hash, in small
//                    granules: tells whether a trace has partials in several
//                    hours, or from before the views, without reading `traces`.
//   traces_arrived   the keys of the partials not looked at yet.
//   traces_split     a merged copy, taken from `traces`, of each trace that
//                    traces_by_hour does not hold in one row. Those are left
//                    out of traces_by_hour and read from here.
//
// settle() turns traces_arrived into traces_split. A read waits for it only a
// moment, then goes to `traces`.
//
// An existing install starts with empty tables. Old summaries are not copied:
// the state holds the first hour the tables are complete from, and a range that
// starts before it reads `traces`. So a build is short, needs little disk,
// blocks no delete, and "drop everything and start again" is always a correct
// answer to a problem. It is the only recovery there is: no step is resumed.
//
// Nothing here is trusted without a check:
//   - a read compares the build id in the state before and after, so it never
//     returns what it read from tables that were removed or replaced meanwhile;
//   - audit() compares the traces written lately with `traces`, copies those
//     that differ (a view that failed after `traces` was written), and removes
//     what `traces` no longer has (a purge by a version without these tables);
//   - any error sends the read to `traces`.

import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { QueryTimeoutError } from '../../core/errors.js';
import type { RepartitionRunner } from './repartition.js';

export const TRACES_BY_HOUR = 'traces_by_hour';
export const TRACE_HOURS = 'trace_hours';
export const TRACES_ARRIVED = 'traces_arrived';
export const TRACES_SPLIT = 'traces_split';
export const TRACES_BY_HOUR_STATE = 'traces_by_hour_state';
export const TRACES_BY_HOUR_LOCK = 'traces_by_hour_lock';

/** Every table this file owns, in the order they are dropped: without the state nobody reads the others. */
export const TRACES_BY_HOUR_TABLES = [
  TRACES_BY_HOUR_STATE, TRACES_BY_HOUR, TRACE_HOURS, TRACES_ARRIVED, TRACES_SPLIT, TRACES_BY_HOUR_LOCK,
] as const;
export const TRACES_BY_HOUR_VIEWS = [`${TRACES_BY_HOUR}_mv`, `${TRACE_HOURS}_mv`, `${TRACES_ARRIVED}_mv`] as const;

const HOUR_MS = 3_600_000;
const HOUR_SQL = `toInt32(intDiv(toUnixTimestamp64Milli(start_time), ${HOUR_MS}))`;
const KEY_HASH_SQL = 'sipHash64(project_id, trace_id)';
const FIRST_HOUR = -2_147_483_648;

/** The hour number of an instant, as HOUR_SQL computes it. */
export function traceHour(ms: number): number {
  return Math.max(FIRST_HOUR, Math.min(2_147_483_647, Math.trunc(ms / HOUR_MS)));
}

// No partition key: ClickHouse refuses an insert block that touches more than
// 100 partitions, and one flush carries the traces of every project, whatever
// start times their clients sent.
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
      error SimpleAggregateFunction(max, UInt8)
    ) ENGINE = AggregatingMergeTree ORDER BY (project_id, hour, trace_id)`,
  [TRACE_HOURS]: `(
      key_hash UInt64,
      first_hour SimpleAggregateFunction(min, Int32),
      last_hour SimpleAggregateFunction(max, Int32),
      end_time SimpleAggregateFunction(max, DateTime64(3)),
      before_views SimpleAggregateFunction(max, UInt8)
    ) ENGINE = AggregatingMergeTree ORDER BY key_hash SETTINGS index_granularity = 128`,
  [TRACES_ARRIVED]: '(project_id String, trace_id String) ENGINE = MergeTree ORDER BY (project_id, trace_id)',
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
  [TRACES_BY_HOUR_STATE]: '(step String, value String, at DateTime64(3)) ENGINE = MergeTree ORDER BY (step, at)',
};

const SUMMARY = 'organization_id, service_name, root_service_name, root_operation_name, start_time, end_time';
const KEY = '(project_id, trace_id)';

const viewSql = (target: string, columns: string): string =>
  `CREATE MATERIALIZED VIEW ${target}_mv TO ${target} AS SELECT ${columns} FROM traces`;
const VIEW_DDL = [
  viewSql(TRACES_BY_HOUR, `project_id, ${HOUR_SQL} AS hour, trace_id, ${SUMMARY}, span_count, error`),
  viewSql(TRACE_HOURS, `${KEY_HASH_SQL} AS key_hash, ${HOUR_SQL} AS first_hour, ${HOUR_SQL} AS last_hour, end_time, 0 AS before_views`),
  viewSql(TRACES_ARRIVED, 'project_id, trace_id'),
];

/**
 * Copies the current merged summary of the traces whose (project_id, trace_id)
 * `keys` selects. A trace only gains spans, so of two copies the one with more
 * spans is the newer, whatever order concurrent copies land in (and whatever
 * the clock does).
 */
function copySplitSql(keys: string): string {
  return `INSERT INTO ${TRACES_SPLIT} (project_id, trace_id, ${SUMMARY}, span_count, error)
    SELECT project_id, trace_id, ${SUMMARY}, span_count, error
    FROM traces FINAL WHERE ${KEY} IN (${keys})`;
}

const ARRIVED_KEYS = `SELECT project_id, trace_id FROM ${TRACES_ARRIVED} WHERE _part IN {parts:Array(String)}`;
/** Arrived traces that traces_by_hour does not hold in one row, or that are already read from their merged copy. */
const ARRIVED_SPLIT_KEYS =
  `${ARRIVED_KEYS} AND (${KEY_HASH_SQL} IN (` +
  `SELECT key_hash FROM ${TRACE_HOURS} WHERE key_hash IN (SELECT ${KEY_HASH_SQL} FROM ${TRACES_ARRIVED} WHERE _part IN {parts:Array(String)})` +
  ' GROUP BY key_hash HAVING min(first_hour) < max(last_hour) OR max(before_views) = 1)' +
  ` OR ${KEY} IN (SELECT project_id, trace_id FROM ${TRACES_SPLIT} WHERE ${KEY} IN (${ARRIVED_KEYS})))`;

/**
 * The rows of `traces FINAL` whose merged start is inside the range bound as
 * p_from and p_to, read by hour: the source of the range reads that
 * TracesByHour.read() sends here. Binds p_from_hour and p_to_hour; `projects`
 * scopes the read to the projects bound as p_pids.
 */
export function tracesOfRangeSql(range: { from: Date; to: Date }, projects: boolean, queryParams: Record<string, unknown>): string {
  queryParams.p_from_hour = traceHour(range.from.getTime());
  queryParams.p_to_hour = traceHour(range.to.getTime());
  const project = projects ? 'project_id IN {p_pids:Array(String)}' : '1';
  const started = 'start_time >= {p_from:DateTime64(3)} AND start_time <= {p_to:DateTime64(3)}';
  const columns = `project_id, trace_id, ${SUMMARY}, span_count, error`;
  return (
    `(SELECT ${columns}, toUInt32(greatest(0, dateDiff('millisecond', start_time, end_time))) AS duration_ms FROM (` +
    `SELECT ${columns} FROM ${TRACES_BY_HOUR} FINAL` +
    ` WHERE ${project} AND hour >= {p_from_hour:Int32} AND hour <= {p_to_hour:Int32} AND ${started}` +
    ` AND ${KEY} NOT IN (SELECT project_id, trace_id FROM ${TRACES_SPLIT} WHERE ${project})` +
    ` UNION ALL SELECT ${columns} FROM ${TRACES_SPLIT} FINAL WHERE ${project} AND ${started}))`
  );
}

export interface TracesByHourOptions {
  heartbeatMs?: number;
  /** A lock whose heartbeat is older than this belongs to a dead process. */
  staleMs?: number;
  /** Wait after the views are created, so inserts that started before are stored. */
  settleMs?: number;
  /** Pause between two maintenance passes. */
  passMs?: number;
  /** Pause after a failed build, doubled each time up to an hour. */
  retryMs?: number;
  /** Shortest time between two audits, all processes together. */
  auditMs?: number;
  /** An arrived part is done once it was handled at this age (its insert has reached every table). */
  arrivedGraceMs?: number;
  /** How long a read waits for settle() before it reads `traces`. */
  readWaitMs?: number;
  /** Reads by hour when that reads less than this share of the rows `traces` would; Infinity always does. */
  rowShare?: number;
  /** More arrived keys than this are not worked off: the tables start again. */
  maxBacklog?: number;
  /** First complete hour of a build (test seam); default the hour after the current one. */
  firstHour?: number;
  log?: (message: string) => void;
}

const DEFAULTS = {
  heartbeatMs: 5_000, staleMs: 60_000, settleMs: 30_000, passMs: 30_000, retryMs: 60_000, auditMs: 5 * 60_000,
  arrivedGraceMs: 1_000, readWaitMs: 300, rowShare: 0.5, maxBacklog: 20_000_000,
};
const MAX_RETRY_MS = 60 * 60_000;
/** Arrived keys handled by one statement. */
const SETTLE_ROWS = 500_000;
/** An audit may take at most this share of the time. */
const AUDIT_SHARE = 1 / 50;
/** An audit looks back this far behind the previous one: updated_at is set a moment before a row is stored. */
const AUDIT_OVERLAP_MS = 120_000;
/** Keys removed by one statement of an audit. */
const ORPHAN_BATCH = 5_000;
const DELETE_ATTEMPTS = 3;
/** How often a delete starts over because a table was removed under it. */
const DELETE_RESTARTS = 20;

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
const errorText = (err: unknown) => String((err as Error)?.message ?? err);
const isMissingTable = (err: unknown) =>
  (err as { type?: string })?.type === 'UNKNOWN_TABLE' || /UNKNOWN_TABLE|Table .* (does not|doesn't) exist|is dropped|TABLE_IS_DROPPED/i.test(errorText(err));

/** A build as the state names it; a new one has a new id. */
interface Build {
  id: string;
  firstHour: number;
}

class BacklogError extends Error {}

/** What to delete from the trace summaries: `where` uses project_id and end_time only, `scope` project_id only. */
export interface TraceDelete {
  where: string;
  scope: string;
  params: Record<string, unknown>;
  /** Everything older goes, for every project: the key hashes too. */
  expired?: boolean;
}

type Range = { from: Date; to: Date; projectIds?: string[] };

/** The by-hour tables of one database, as one process sees them. */
export class TracesByHour {
  private readonly o: typeof DEFAULTS & TracesByHourOptions;
  private readonly owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`.replace(/[^A-Za-z0-9._:-]/g, '_');
  private stopped = false;
  private currentSettle: Promise<void> | null = null;
  private nextSettle: Promise<void> | null = null;
  private failures = 0;
  private buildNotBefore = 0;
  private auditNotBefore = 0;
  private lastMessage = '';

  /** `run` serves the checks of the reads, `long` (no time limit) everything that copies or deletes. */
  constructor(
    private readonly run: RepartitionRunner,
    private readonly long: RepartitionRunner = run,
    options: TracesByHourOptions = {},
  ) {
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

  // --------------------------------------------------------------------------
  // State and lock
  // --------------------------------------------------------------------------

  /** The given tables that exist, with their uuid: a table that was dropped and created again has another one. */
  private async present(names: readonly string[]): Promise<Map<string, string>> {
    const rows = await this.long.rows<{ name: string; uuid: string }>(
      'SELECT name, toString(uuid) AS uuid FROM system.tables WHERE database = currentDatabase() AND name IN {names:Array(String)}',
      { names: [...names] },
    );
    return new Map(rows.map((r) => [r.name, r.uuid]));
  }

  private async step(step: string): Promise<string | null> {
    try {
      const [row] = await this.run.rows<{ value: string }>(
        `SELECT value FROM ${TRACES_BY_HOUR_STATE} WHERE step = {step:String} ORDER BY at DESC LIMIT 1`, { step },
      );
      return row?.value ?? null;
    } catch (err) {
      if (isMissingTable(err)) return null;
      throw err;
    }
  }

  private mark(step: string, value: string): Promise<void> {
    return this.long.command(`INSERT INTO ${TRACES_BY_HOUR_STATE} (step, value, at) SELECT {step:String}, {value:String}, now64(3)`, { step, value });
  }

  /** The complete build, asked every time: another process may have removed or replaced it. */
  async build(): Promise<Build | null> {
    const [id, firstHour] = (await this.step('ready'))?.split('|') ?? [];
    return id ? { id, firstHour: Number(firstHour) } : null;
  }

  private beat(): Promise<void> {
    return this.long.command(`INSERT INTO ${TRACES_BY_HOUR_LOCK} (owner, beat_at) SELECT {owner:String}, now64(3)`, { owner: this.owner });
  }

  /** Drops a lock whose holder is dead. True when there is no lock afterwards. */
  private async clearStaleLock(): Promise<boolean> {
    const [lock] = await this.long.rows<{ age: string | number }>(
      `SELECT dateDiff('millisecond', toDateTime64(metadata_modification_time, 3), now64(3)) AS age
       FROM system.tables WHERE database = currentDatabase() AND name = {name:String}`,
      { name: TRACES_BY_HOUR_LOCK },
    );
    if (!lock) return true;
    if (Number(lock.age) <= this.o.staleMs) return false;
    const [beat] = await this.long.rows<{ ms: string | number }>(
      `SELECT dateDiff('millisecond', max(beat_at), now64(3)) AS ms FROM ${TRACES_BY_HOUR_LOCK}`,
    ).catch(() => []);
    if (!beat || Number(beat.ms) <= this.o.staleMs) return false;
    await this.long.command(`DROP TABLE IF EXISTS ${TRACES_BY_HOUR_LOCK} SYNC`);
    return true;
  }

  private async acquire(): Promise<boolean> {
    if (!(await this.clearStaleLock())) return false;
    try {
      await this.long.command(`CREATE TABLE ${TRACES_BY_HOUR_LOCK} (owner String, beat_at DateTime64(3)) ENGINE = MergeTree ORDER BY beat_at`);
    } catch (err) {
      if (/already exists/i.test(errorText(err))) return false;
      throw err;
    }
    await this.beat();
    return true;
  }

  /** Two processes can take over the same dead lock: the first owner in the table keeps it. */
  private async owns(): Promise<boolean> {
    const [row] = await this.long.rows<{ owner: string }>(`SELECT argMin(owner, beat_at) AS owner FROM ${TRACES_BY_HOUR_LOCK}`);
    return row?.owner === this.owner;
  }

  private async checkOwner(): Promise<void> {
    if (this.stopped) throw new Error('the process is stopping');
    if (!(await this.owns())) throw new Error('another process took over the by-hour trace tables');
  }

  // --------------------------------------------------------------------------
  // Build
  // --------------------------------------------------------------------------

  /** The state goes first, so no read uses the rest; then the views, which would fail the inserts into `traces` without their tables. */
  private async drop(): Promise<void> {
    await this.long.command(`DROP TABLE IF EXISTS ${TRACES_BY_HOUR_STATE} SYNC`);
    for (const view of TRACES_BY_HOUR_VIEWS) await this.long.command(`DROP VIEW IF EXISTS ${view} SYNC`);
    for (const table of TRACES_BY_HOUR_TABLES) {
      if (table !== TRACES_BY_HOUR_LOCK) await this.long.command(`DROP TABLE IF EXISTS ${table} SYNC`);
    }
  }

  /** Removes everything this file created; the reads go back to `traces`. */
  async remove(): Promise<void> {
    await this.drop();
    await this.long.command(`DROP TABLE IF EXISTS ${TRACES_BY_HOUR_LOCK} SYNC`);
  }

  private async createTables(): Promise<void> {
    for (const [name, ddl] of Object.entries(TABLE_DDL)) await this.long.command(`CREATE TABLE ${name} ${ddl}`);
  }

  private async serverNow(): Promise<number> {
    const [row] = await this.long.rows<{ ms: string | number }>('SELECT toUnixTimestamp64Milli(now64(3)) AS ms');
    return Number(row.ms);
  }

  /**
   * Creates the traces table (`createTraces`) together with the by-hour tables
   * when the database has none yet: those are complete from the start then. On
   * an existing install it only runs `createTraces`; maintain() does the rest.
   */
  async initialize(createTraces: () => Promise<void>): Promise<void> {
    let fresh = !(await this.present(['traces'])).has('traces') && (await this.acquire());
    if (fresh && (await this.present(['traces'])).has('traces')) {
      // Another process went through all of this between the two looks.
      await this.long.command(`DROP TABLE IF EXISTS ${TRACES_BY_HOUR_LOCK} SYNC`);
      fresh = false;
    }
    if (!fresh) {
      await createTraces();
      // Another process is creating a new install: its views must exist before this one writes.
      const until = Date.now() + this.o.staleMs;
      while (Date.now() < until && (await this.present([TRACES_BY_HOUR_LOCK])).size > 0) {
        if ((await this.step('fresh').catch(() => '')) === null || (await this.build().catch(() => null))) break;
        await sleep(50);
      }
      return;
    }
    try {
      await this.drop(); // leftovers without a traces table belong to a dropped one
      await this.createTables();
      await this.mark('fresh', '');
      await createTraces();
      for (const ddl of VIEW_DDL) await this.long.command(ddl);
      // An older process may have created and written the table meanwhile.
      const [written] = await this.long.rows('SELECT 1 AS one FROM traces LIMIT 1');
      if (written) {
        await this.drop();
      } else {
        await this.mark('audited', String(await this.serverNow()));
        await this.mark('ready', `${randomUUID()}|${FIRST_HOUR}`);
      }
    } finally {
      await this.long.command(`DROP TABLE IF EXISTS ${TRACES_BY_HOUR_LOCK} SYNC`).catch(() => undefined);
    }
  }

  /**
   * Creates empty tables on an existing install and marks the hour they are
   * complete from. Always starts from nothing. False when another process is
   * at it. A failure removes everything again.
   */
  async rebuild(): Promise<boolean> {
    if (!(await this.acquire())) return false;
    const timer = setInterval(() => { this.beat().catch(() => undefined); }, this.o.heartbeatMs);
    try {
      await this.checkOwner();
      await this.drop();
      await this.createTables();
      for (const ddl of VIEW_DDL) await this.long.command(ddl);
      const created = await this.present([...TRACES_BY_HOUR_TABLES, ...TRACES_BY_HOUR_VIEWS]);

      // Inserts that started without the views must be stored before the keys are read.
      const until = (await this.serverNow()) + this.o.settleMs;
      for (let left = this.o.settleMs; left > 0; left = until - (await this.serverNow())) {
        await this.checkOwner();
        await sleep(Math.min(left, 1_000));
      }

      // Every trace stored by now may have partials the views never saw: when
      // more of it arrives it is read from a merged copy. Hashes and hours only.
      await this.checkOwner();
      const now = await this.serverNow();
      await this.long.command(
        `INSERT INTO ${TRACE_HOURS} (key_hash, first_hour, last_hour, end_time, before_views)
         SELECT ${KEY_HASH_SQL}, ${HOUR_SQL}, ${HOUR_SQL}, end_time, 1 FROM traces SETTINGS max_threads = 2`,
      );
      // Clients with a wrong clock: traces stored already that start in the complete hours.
      const firstHour = this.o.firstHour ?? traceHour(now) + 1;
      await this.long.command(copySplitSql(`SELECT project_id, trace_id FROM traces WHERE ${HOUR_SQL} >= ${firstHour}`));

      // Another process that took over, or removed the tables, left others in their place.
      await this.checkOwner();
      const present = await this.present([...TRACES_BY_HOUR_TABLES, ...TRACES_BY_HOUR_VIEWS]);
      for (const [name, uuid] of created) {
        if (present.get(name) !== uuid) throw new Error(`${name} was replaced by another process`);
      }
      await this.mark('audited', String(now + AUDIT_OVERLAP_MS));
      await this.mark('ready', `${randomUUID()}|${firstHour}`);
      this.log('Trace summaries are kept by start hour from the next hour on; ranges that start earlier read the whole traces table');
      return true;
    } catch (err) {
      if (await this.owns().catch(() => false)) await this.drop().catch(() => undefined);
      throw err;
    } finally {
      clearInterval(timer);
      // Left behind when this fails: the next pass of any process removes it once it is stale.
      if (await this.owns().catch(() => false)) {
        await this.long.command(`DROP TABLE IF EXISTS ${TRACES_BY_HOUR_LOCK} SYNC`).catch(() => undefined);
      }
    }
  }

  /** Runs passes until stop(). Never rejects. */
  async maintain(): Promise<void> {
    while (!this.stopped) {
      await this.pass().catch((err) => {
        if (!this.stopped) this.log(`Maintaining the by-hour trace tables failed, a later pass tries again: ${errorText(err)}`);
      });
      const until = Date.now() + this.o.passMs;
      while (!this.stopped && Date.now() < until) {
        await new Promise((resolve) => { setTimeout(resolve, Math.min(250, this.o.passMs)).unref(); });
      }
    }
  }

  /** Builds when there is no build, otherwise cleans up, settles and audits. */
  async pass(): Promise<void> {
    if (!(await this.build())) {
      if (Date.now() < this.buildNotBefore) return;
      await this.tryRebuild();
      return;
    }
    await this.clearStaleLock(); // its holder died after the last step
    try {
      await this.settle();
      await this.audit();
    } catch (err) {
      if (!(err instanceof BacklogError)) throw err;
      this.log(`${err.message}; starting the by-hour trace tables again`);
      await this.tryRebuild();
    }
  }

  private async tryRebuild(): Promise<void> {
    try {
      await this.rebuild();
      this.failures = 0;
    } catch (err) {
      this.buildNotBefore = Date.now() + Math.min(MAX_RETRY_MS, this.o.retryMs * 2 ** this.failures);
      this.failures++;
      throw err;
    }
  }

  // --------------------------------------------------------------------------
  // Reads
  // --------------------------------------------------------------------------

  /**
   * Runs `query` by hour when that is correct and cheaper for traces starting
   * in the range, otherwise on `traces`. Only a time limit of the query itself
   * is passed on: after any other trouble the answer comes from `traces`.
   */
  async read<T>(range: Range, query: (byHour: boolean) => Promise<T>): Promise<T> {
    const build = await this.usable(range).catch((err) => {
      this.log(`Reading the whole traces table, the by-hour trace tables cannot be used: ${errorText(err)}`);
      return null;
    });
    if (build) {
      try {
        const result = await query(true);
        if ((await this.build())?.id === build.id) return result;
      } catch (err) {
        if (err instanceof QueryTimeoutError) throw err;
        this.log(`Reading the whole traces table, the by-hour trace tables failed: ${errorText(err)}`);
      }
    }
    return query(false);
  }

  private async usable(range: Range): Promise<Build | null> {
    const narrows = this.narrows(range).catch(() => false); // fails without the tables
    const build = await this.build();
    if (!build || traceHour(range.from.getTime()) < build.firstHour || !(await narrows)) return null;
    // After the look at the build: what is settled must belong to it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), this.o.readWaitMs); });
    try {
      return (await Promise.race([this.settle().then(() => true), late])) ? build : null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Whether the range reads much less by hour than `traces` does, by the row counts of the two primary indexes. */
  private async narrows(range: Range): Promise<boolean> {
    if (this.o.rowShare === Infinity) return true;
    const project = range.projectIds ? 'project_id IN {pids:Array(String)}' : '1';
    const estimate = (table: string, where: string) =>
      `(SELECT sum(rows) FROM (EXPLAIN ESTIMATE SELECT count() FROM ${table} WHERE ${where}))`;
    const [row] = await this.run.rows<{ by_hour: string | number; whole: string | number }>(
      `SELECT ${estimate(TRACES_BY_HOUR, `${project} AND hour >= {a:Int32} AND hour <= {b:Int32}`)} AS by_hour, ${estimate('traces', project)} AS whole`,
      { pids: range.projectIds ?? [], a: traceHour(range.from.getTime()), b: traceHour(range.to.getTime()) },
    );
    return Number(row.by_hour) < Number(row.whole) * this.o.rowShare;
  }

  // --------------------------------------------------------------------------
  // Settle
  // --------------------------------------------------------------------------

  /**
   * Takes the merged copy of every trace that arrived before the call and
   * needs one. Callers that wait share one run: the one after the current,
   * because that one may have looked before their traces arrived.
   */
  settle(): Promise<void> {
    if (!this.nextSettle) {
      const next = (async () => {
        await this.currentSettle?.catch(() => undefined);
        this.nextSettle = null;
        this.currentSettle = this.settleArrived();
        await this.currentSettle;
      })();
      next.catch(() => undefined); // a read may have stopped waiting
      this.nextSettle = next;
    }
    return this.nextSettle;
  }

  private arrivedParts(): Promise<{ name: string; rows: string | number; age: string | number }[]> {
    return this.long.rows(
      `SELECT name, rows, dateDiff('millisecond', toDateTime64(modification_time, 3), now64(3)) AS age FROM system.parts
       WHERE database = currentDatabase() AND table = {t:String} AND active ORDER BY min_block_number`,
      { t: TRACES_ARRIVED },
    );
  }

  private async settleArrived(): Promise<void> {
    const handled = new Set<string>();
    let todo = await this.arrivedParts();
    const backlog = todo.reduce((sum, p) => sum + Number(p.rows), 0);
    if (backlog > this.o.maxBacklog) throw new BacklogError(`${backlog} arrived traces are waiting`);

    for (let round = 0; todo.length > 0; round++) {
      if (round === 10) throw new Error('the arrived traces keep being merged');
      for (let i = 0; i < todo.length;) {
        const batch = [todo[i++]];
        for (let n = Number(batch[0].rows); i < todo.length && n + Number(todo[i].rows) <= SETTLE_ROWS; i++) {
          n += Number(todo[i].rows);
          batch.push(todo[i]);
        }
        await this.long.command(copySplitSql(ARRIVED_SPLIT_KEYS), { parts: batch.map((p) => p.name) });
      }
      // A part that was merged meanwhile may not have been read: its rows are in a new one.
      const now = await this.arrivedParts();
      const active = new Set(now.map((p) => p.name));
      const unsure = todo.some((p) => !active.has(p.name));
      for (const p of todo) {
        if (!active.has(p.name)) continue;
        handled.add(p.name);
        // The tables of one insert are committed one after the other, so a young
        // part is handled again by the next run. modification_time is in seconds.
        if (Number(p.age) < this.o.arrivedGraceMs + 1_000 || !/^[A-Za-z0-9_-]+$/.test(p.name)) continue;
        await this.long.command(`ALTER TABLE ${TRACES_ARRIVED} DROP PART '${p.name}'`).catch(() => undefined);
      }
      todo = unsure ? now.filter((p) => !handled.has(p.name)) : [];
    }
  }

  // --------------------------------------------------------------------------
  // Audit
  // --------------------------------------------------------------------------

  /**
   * Compares the by-hour tables with `traces`: copies every trace written
   * since the last audit whose summary differs, and removes the traces and
   * projects that `traces` no longer has. Skipped when some process did it a
   * moment ago; a slow one spaces the next ones out.
   */
  async audit(): Promise<void> {
    if (Date.now() < this.auditNotBefore) return;
    const now = await this.serverNow();
    const last = Number(await this.step('audited'));
    if (now - last < this.o.auditMs) return;
    const started = Date.now();
    await this.repairSince(last, now);
    await this.removeOrphans();
    // Not later than what was already marked by a build: its first audit starts there.
    await this.mark('audited', String(Math.max(last, now)));
    this.auditNotBefore = Date.now() + Math.max(this.o.auditMs, (Date.now() - started) / AUDIT_SHARE);
  }

  private async repairSince(last: number, now: number): Promise<void> {
    const written =
      `updated_at >= toDateTime(${Math.floor(Math.max(0, last - AUDIT_OVERLAP_MS) / 1000)})` +
      ` AND updated_at <= toDateTime(${Math.floor((now - this.o.arrivedGraceMs) / 1000)})`;
    const [size] = await this.long.rows<{ n: string | number }>(`SELECT count() AS n FROM traces WHERE ${written}`);
    if (Number(size.n) === 0) return;
    if (Number(size.n) > this.o.maxBacklog) throw new BacklogError(`${size.n} traces were written since the last audit`);
    const keys = `SELECT project_id, trace_id FROM traces WHERE ${written}`;
    const columns = 'project_id, trace_id, start_time, end_time, span_count, error';
    const different =
      `SELECT project_id, trace_id FROM traces FINAL WHERE ${KEY} IN (${keys})` +
      ` AND (${columns}) NOT IN (SELECT ${columns} FROM ${TRACES_BY_HOUR} FINAL` +
      ` WHERE hour IN (SELECT DISTINCT ${HOUR_SQL} FROM traces WHERE ${written}) AND ${KEY} IN (${keys})` +
      ` AND ${KEY} NOT IN (SELECT project_id, trace_id FROM ${TRACES_SPLIT}))` +
      ` AND (${columns}) NOT IN (SELECT ${columns} FROM ${TRACES_SPLIT} FINAL WHERE ${KEY} IN (${keys}))`;
    const [found] = await this.long.rows<{ n: string | number }>(`SELECT count() AS n FROM (${different})`);
    if (Number(found.n) === 0) return;
    await this.long.command(copySplitSql(different));
    this.log(`Repaired ${found.n} trace summaries missing from the by-hour trace tables`);
  }

  /** A purge by a process that does not know these tables leaves its rows here; so would a copy that ran next to a delete. */
  private async removeOrphans(): Promise<void> {
    const projects = () => this.long.rows<{ project_id: string }>(
      `SELECT DISTINCT project_id FROM (SELECT DISTINCT project_id FROM ${TRACES_BY_HOUR} UNION ALL SELECT DISTINCT project_id FROM ${TRACES_SPLIT})
       WHERE project_id NOT IN (SELECT DISTINCT project_id FROM traces)`,
    );
    const suspects = new Set((await projects()).map((r) => r.project_id));
    if (suspects.size > 0) {
      // The first traces of a new project can be here a moment before they are in `traces`.
      await sleep(this.o.arrivedGraceMs);
      const gone = (await projects()).map((r) => r.project_id).filter((id) => suspects.has(id));
      for (const table of gone.length > 0 ? [TRACES_BY_HOUR, TRACES_SPLIT] : []) {
        await this.long.command(`DELETE FROM ${table} WHERE project_id IN {gone:Array(String)}`, { gone });
      }
    }

    const keys = () => this.long.rows<{ p: string; t: string }>(
      `SELECT DISTINCT project_id AS p, trace_id AS t FROM ${TRACES_SPLIT}
       WHERE ${KEY} NOT IN (SELECT project_id, trace_id FROM traces WHERE ${KEY} IN (SELECT project_id, trace_id FROM ${TRACES_SPLIT}))
       LIMIT ${ORPHAN_BATCH}`,
    );
    for (let batch = await keys(); batch.length > 0; batch = batch.length < ORPHAN_BATCH ? [] : await keys()) {
      const params = { ps: batch.map((r) => r.p), ts: batch.map((r) => r.t) };
      // traces_by_hour first: without the copy its rows would be read.
      for (const table of [TRACES_BY_HOUR, TRACES_SPLIT]) {
        await this.long.command(`DELETE FROM ${table} WHERE ${KEY} IN (SELECT arrayJoin(arrayZip({ps:Array(String)}, {ts:Array(String)})))`, params);
      }
    }
  }

  // --------------------------------------------------------------------------
  // Deletes
  // --------------------------------------------------------------------------

  /**
   * Deletes trace summaries from `traces` and from whatever by-hour tables
   * exist, in any state, then checks that nothing is left and repeats. Throws
   * when rows remain, so the caller does not take it for done.
   *
   * Partial rows go by their own end time, except those of a split trace: it
   * goes or stays as a whole, by its merged end.
   */
  async delete({ where, scope, params, expired }: TraceDelete): Promise<void> {
    if ((await this.present([TRACES_SPLIT])).size > 0) {
      // Current copies know the merged ends; without them the delete is still complete.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, 30_000); });
      await Promise.race([this.settle(), late]).catch(() => undefined);
      clearTimeout(timer);
    }
    let restarts = 0;
    for (let attempt = 1; ; attempt++) {
      let left: string[];
      try {
        left = await this.deleteOnce(where, scope, params, expired === true);
      } catch (err) {
        // A build that starts or gives up right now removes its tables: look again at which there are.
        if (!isMissingTable(err) || ++restarts > DELETE_RESTARTS) throw err;
        attempt--;
        await sleep(100);
        continue;
      }
      if (left.length === 0) return;
      if (attempt === DELETE_ATTEMPTS) {
        throw new Error(`[ClickHouse] Trace summaries to delete are still in ${left.join(', ')}; the delete has to run again`);
      }
    }
  }

  private async deleteOnce(where: string, scope: string, params: Record<string, unknown>, expired: boolean): Promise<string[]> {
    const tables = await this.present(TRACES_BY_HOUR_TABLES);
    const split = `SELECT project_id, trace_id FROM ${TRACES_SPLIT} FINAL WHERE ${scope}`;
    const rows = tables.has(TRACES_SPLIT) ? `(((${where}) AND ${KEY} NOT IN (${split})) OR ${KEY} IN (${split} AND (${where})))` : where;
    const targets: [string, string][] = [['traces', rows]];
    if (tables.has(TRACES_BY_HOUR)) targets.push([TRACES_BY_HOUR, rows]);
    if (tables.has(TRACES_SPLIT)) targets.push([TRACES_SPLIT, where]);
    if (expired && tables.has(TRACE_HOURS)) targets.push([TRACE_HOURS, where]);
    const hit = async (table: string, condition: string) =>
      (await this.long.rows(`SELECT 1 AS one FROM ${table} WHERE ${condition} LIMIT 1`, params)).length > 0;

    for (const [table, condition] of targets) {
      if (await hit(table, condition)) await this.long.command(`DELETE FROM ${table} WHERE ${condition}`, params);
    }
    // A copy that read `traces` before the delete may still be writing.
    const started = Date.now();
    while (tables.has(TRACES_SPLIT)) {
      const waited = (Date.now() - started) / 1000;
      const copying = await this.long.rows(
        `SELECT 1 AS one FROM system.processes
         WHERE current_database = currentDatabase() AND elapsed >= ${waited} AND query LIKE 'INSERT INTO ${TRACES_SPLIT}%' LIMIT 1`,
      );
      if (copying.length === 0) break;
      if (waited > 300) return [TRACES_SPLIT];
      await sleep(50);
    }
    const left: string[] = [];
    for (const [table, condition] of targets) if (await hit(table, condition)) left.push(table);
    return left;
  }
}
