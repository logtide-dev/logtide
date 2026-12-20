// ============================================================================
// ClickHouse: online move of a MergeTree table to a new layout
// ============================================================================
// Before 1.6.3 the logs and spans tables were partitioned by month. Retention
// then had to delete rows with ALTER TABLE ... DELETE, a mutation that rewrites
// every part of the month it touches (the whole month, since merged parts mix
// all days), every night. With daily partitions the max retention drops whole
// days (DROP PARTITION, no write at all) and a shorter retention rewrites one
// day only.
//
// Before 1.9.2 the spans were sorted by trace inside a day, so every read of an
// hour read the whole day (see SPANS_SORTING_KEY).
//
// Neither key of a table can be altered, so the data is copied into a new
// table while the old one keeps serving reads and writes:
//
//   1. copy   every day of the old table goes through a staging table and lands
//             in the new table with REPLACE PARTITION, so a copy interrupted at
//             any point is simply redone (a day replaced twice is the same day)
//   2. follow rows written since their day was copied are added, from the parts
//             written since the last round, until a round is short
//   3. swap   EXCHANGE TABLES: writes and reads move to the new table at once,
//             and the rows of the last moment are added
//   4. finish once no insert into the old table runs any more, every row it
//             holds more often than the new one is added; deletes that reached
//             either table meanwhile are queued again on the new one, since a
//             row added after its delete would stay; then the old table is
//             dropped
//
// Rows are compared by how often each table holds them, so a row stored twice
// stays twice, and a step that runs again adds nothing.
//
// One process runs it, under a lock table with a heartbeat (like the traces
// migration), and the engine calls it again until the table is done, so a move
// whose process died goes on in another. While the lock exists, the engine
// refuses row deletes on the table (retention, project purge); those jobs fail
// and retry on their next run. A delete that slips through (from a process that
// looked for the lock just before, or runs an older version) is noticed: before
// the swap the copy starts over, after it see step 4. A dropped partition
// leaves no trace in ClickHouse: before the swap its day is dropped from the
// copy as well, after it a copied day that is gone is not added again. What can
// return is a day dropped in the instant of the swap, or one that got new rows
// after its drop. Whole days are dropped for their age alone, so the next
// retention run drops them again.
//
// The copy needs about the size of the table in free disk space. When the disk
// does not have it, also halfway, the move is given up with a warning and the
// table keeps its layout, where everything works, only at a higher cost. So
// does a table that somebody changed by hand.

import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

export const DAILY_PARTITION_KEY = 'toYYYYMMDD(time)';

/** Hours since the epoch, whatever the server time zone. Truncates, so hour 0 also holds the last hour of 1969. */
export const SPAN_HOUR_SQL = 'intDiv(toUnixTimestamp64Milli(time), 3600000)';

/**
 * Sorting key of the spans: an hour of a project lies together, and inside it
 * every trace does, so a range reads its hours and a trace lookup without a
 * time reads a granule or two per hour, most of which its bloom filter skips.
 *
 * Not toStartOfHour: it wraps around for times outside 1970..2106, which are
 * stored, and a range would then miss rows. And `time` itself must not follow
 * in the key: ClickHouse matches a condition on `time` to that column only,
 * and prunes nothing by the hour.
 */
export const SPANS_SORTING_KEY = `project_id, ${SPAN_HOUR_SQL}, trace_id`;
/** Tells the spans apart in the delta of a move: a repeated span id is a row of its own. */
export const SPANS_ROW_KEY = '(project_id, trace_id, span_id, time, end_time, ingested_at)';
/** Until 1.9.1. */
export const OLD_SPANS_SORTING_KEY = 'project_id, trace_id, time';

export interface RepartitionSpec {
  /** Table to move, e.g. 'logs'. */
  table: string;
  /** CREATE TABLE statement of the target layout for the given name. */
  ddl: (name: string) => string;
  /** Light expression that tells rows apart in the delta; rows that share it are compared whole. */
  key: string;
  /**
   * Sorting keys of older versions, as system.tables has them: a table with
   * one of these moves. Any other is left alone, so that a version that runs
   * next to a newer one never moves a table back.
   */
  oldSortingKeys?: string[];
  /** What older versions created besides `ddl` (`indexes` as "name expression type granularity"). Anything else was made by hand. */
  known?: { sortingKeys?: string[]; projections?: string[]; indexes?: string[] };
  /**
   * Idempotent statements (ADD COLUMN IF NOT EXISTS ...) that bring a table of
   * an older layout up to `ddl`. Run on a new table left by an interrupted move
   * of an older version, whose structure must match the stage table for
   * REPLACE PARTITION.
   */
  upgrade?: (name: string) => string[];
}

export interface RepartitionRunner {
  /** `signal` ends the wait, not what the server already does. A move finds its statements by `queryId`. */
  command(query: string, params?: Record<string, unknown>, signal?: AbortSignal, queryId?: string): Promise<void>;
  rows<T>(query: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<T[]>;
}

export interface RepartitionOptions {
  heartbeatMs?: number;
  staleMs?: number;
  /** Wait after the swap before the old table is compared for the last time. */
  settleMs?: number;
  /** How long to wait for inserts that began before the swap; then the move fails, and is tried again. */
  insertWaitMs?: number;
  /** How long to wait for deletes queued before the move; it is put off when they take longer. */
  deleteWaitMs?: number;
  /** How long to wait for a statement of a holder that died to end. */
  killWaitMs?: number;
  /** Free space needed, as a multiple of what is left to copy. */
  freeSpaceFactor?: number;
  /** A day that misses more rows than this is copied again, not added to row by row. */
  recopyRows?: number;
  /** Ends the move at its next step; a later call goes on with it. */
  stopped?: () => boolean;
  log?: (message: string) => void;
  /** Test seam: runs after the copy, before the swap, while the lock is held. */
  afterCopy?: () => Promise<void>;
  /** How soon the engine looks again at a move that is pending or failed. */
  retryMs?: number;
  /** The same for a table that was not moved. */
  skippedRetryMs?: number;
}

const DEFAULTS = {
  heartbeatMs: 5_000, staleMs: 60_000, settleMs: 5_000, insertWaitMs: 5 * 60_000, deleteWaitMs: 10 * 60_000, killWaitMs: 60_000,
  freeSpaceFactor: 1.2, recopyRows: 100_000,
};
/** Following the writes ends with a round this short, or with the last of FOLLOW_ROUNDS. */
const SHORT_ROUND_MS = 1_000;
const FOLLOW_ROUNDS = 20;
/** Parts are told apart by the second they were written in: look back a little further. */
const PART_MARGIN_S = 10;

export const lockTable = (table: string) => `${table}_repartition_lock`;
export const newTable = (table: string) => `${table}_repartition_new`;
const stageTable = (table: string) => `${table}_repartition_stage`;
const doneTable = (table: string) => `${table}_repartition_done`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Layout { partition: string; sorting: string; engine: string }

async function layoutOf(run: RepartitionRunner, table: string): Promise<Layout | null> {
  const rows = await run.rows<Layout>(
    `SELECT partition_key AS partition, sorting_key AS sorting, engine_full AS engine
     FROM system.tables WHERE database = currentDatabase() AND name = {name:String}`,
    { name: table },
  );
  return rows[0] ?? null;
}

export function isDaily(key: string | null): boolean {
  return key !== null && key.replace(/\s/g, '') === DAILY_PARTITION_KEY;
}

function isCurrent(spec: RepartitionSpec, layout: Layout): boolean {
  const plain = (key: string) => key.replace(/\s/g, '');
  return isDaily(layout.partition) && !spec.oldSortingKeys?.some((old) => plain(old) === plain(layout.sorting));
}

/** True while a move of this table is running or was interrupted (deletes must wait). */
export async function repartitionPending(run: RepartitionRunner, table: string): Promise<boolean> {
  const rows = await run.rows<{ n: string | number }>(
    'SELECT count() AS n FROM system.tables WHERE database = currentDatabase() AND name = {name:String}',
    { name: lockTable(table) },
  );
  return Number(rows[0]?.n ?? 0) > 0;
}

/** Throws while a move of the table is pending. */
export async function assertNotMoving(run: RepartitionRunner, table: string): Promise<void> {
  if (await repartitionPending(run, table)) {
    throw new Error(`[ClickHouse] Deletes on ${table} are paused while it moves to its new layout; they run again once the move is over.`);
  }
}

/** Physical columns shared by both tables, in the old table's order (MATERIALIZED/ALIAS are recomputed). */
async function copyColumns(run: RepartitionRunner, from: string, to: string): Promise<string> {
  const rows = await run.rows<{ name: string }>(
    `SELECT name FROM system.columns
     WHERE database = currentDatabase() AND table = {from:String} AND default_kind NOT IN ('MATERIALIZED', 'ALIAS')
       AND name IN (SELECT name FROM system.columns WHERE database = currentDatabase() AND table = {to:String}
                    AND default_kind NOT IN ('MATERIALIZED', 'ALIAS'))
     ORDER BY position`,
    { from, to },
  );
  return rows.map((r) => `\`${r.name}\``).join(', ');
}

async function days(run: RepartitionRunner, table: string): Promise<number[]> {
  const rows = await run.rows<{ d: string | number }>(
    `SELECT DISTINCT toYYYYMMDD(time) AS d FROM ${table} ORDER BY d`,
  );
  return rows.map((r) => Number(r.d));
}

/** What somebody changed on a table, next to `next` in the target layout: the move would lose it. */
async function madeByHand(run: RepartitionRunner, spec: RepartitionSpec, table: string, next: string): Promise<string[]> {
  const definition = async (name: string) => (await run.rows<{ ddl: string; engine: string; sorting: string; partition: string; views: string[] }>(
    `SELECT create_table_query AS ddl, engine_full AS engine, sorting_key AS sorting, partition_key AS partition, dependencies_table AS views
     FROM system.tables WHERE database = currentDatabase() AND name = {name:String}`, { name },
  ))[0];
  const [from, to] = [await definition(table), await definition(next)];
  const plain = (key: string) => key.replace(/\s/g, '');
  const found: string[] = [];
  if (!/^MergeTree\b/.test(from.engine)) found.push(`engine ${from.engine.split(/[ (]/)[0]}`);
  if (!['toYYYYMM(time)', DAILY_PARTITION_KEY].includes(plain(from.partition))) found.push(`partition key ${from.partition}`);
  const sortingKeys = [to.sorting, ...(spec.oldSortingKeys ?? []), ...(spec.known?.sortingKeys ?? [])].map(plain);
  if (!sortingKeys.includes(plain(from.sorting))) found.push(`sorting key ${from.sorting}`);
  for (const clause of ['TTL', 'SAMPLE BY', 'PRIMARY KEY', 'CONSTRAINT']) {
    if (new RegExp(`\\b${clause}\\b`).test(from.ddl)) found.push(clause);
  }
  for (const setting of (from.engine.split(/\bSETTINGS\b/)[1] ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    if (setting !== 'index_granularity = 8192' && !/^(replace_long_file_name_to_hash|finished_mutations_to_keep) = /.test(setting)) found.push(`setting ${setting}`);
  }
  const projections = (ddl: string) => [...ddl.matchAll(/\bPROJECTION\s+`?(\w+)/g)].map((m) => m[1]);
  const knownProjections = [...projections(to.ddl), ...(spec.known?.projections ?? [])];
  found.push(...projections(from.ddl).filter((name) => !knownProjections.includes(name)).map((name) => `projection ${name}`));
  found.push(...from.views.map((view) => `view ${view}`));

  const indexes = async (name: string) => (await run.rows<{ name: string; expr: string; type: string; granularity: string | number }>(
    `SELECT name, expr, type_full AS type, granularity FROM system.data_skipping_indices
     WHERE database = currentDatabase() AND table = {name:String}`, { name },
  )).map((i) => `${i.name} ${i.expr} ${i.type} ${i.granularity}`);
  const knownIndexes = [...(await indexes(next)), ...(spec.known?.indexes ?? [])];
  found.push(...(await indexes(table)).filter((i) => !knownIndexes.includes(i)).map((i) => `index ${i.split(' ')[0]}`));

  const columns = async (name: string) => (await run.rows<{ name: string; type: string; codec: string }>(
    `SELECT name, type, compression_codec AS codec FROM system.columns WHERE database = currentDatabase() AND table = {name:String}`, { name },
  )).map((x) => `${x.name} ${x.type.replace(/LowCardinality\((.*)\)/, '$1')} ${x.codec}`);
  const knownColumns = await columns(next);
  found.push(...(await columns(table)).filter((x) => !knownColumns.includes(x)).map((x) => `column ${x.split(' ')[0]}`));
  return found;
}

/** A command of system.mutations without the parentheses some versions put around it. */
export const bareCommand = (command: string): string => (command.startsWith('(') && command.endsWith(')') ? command.slice(1, -1) : command);

/** The deletes of a table that are newer than `after`: the number in a mutation id grows with every one. */
async function deletesOf(run: RepartitionRunner, table: string, after: number): Promise<{ version: number; command: string; done: boolean }[]> {
  const rows = await run.rows<{ id: string; command: string; is_done: number }>(
    'SELECT mutation_id AS id, command, is_done FROM system.mutations WHERE database = currentDatabase() AND table = {name:String}', { name: table },
  );
  return rows
    .map((m) => ({ version: Number(/\d+/.exec(m.id)?.[0] ?? 0), command: bareCommand(m.command), done: Number(m.is_done) === 1 }))
    .filter((m) => m.version > after && m.command.startsWith('DELETE '))
    .sort((a, b) => a.version - b.version);
}

/** What a comparison may hold in memory before it goes on on disk. */
const SPILL = 'SETTINGS max_bytes_before_external_group_by = 500000000, max_bytes_before_external_sort = 500000000';

/** The part of a day to look at: the rows of these parts of the one table, and the rows of their times in the other. */
interface Recent { parts: string[]; lo: string | number; hi: string | number }

/** The rows of one day that `from` holds more often than `to`. */
class Missing {
  private readonly params: Record<string, unknown>;
  private readonly source: string;
  private readonly target: string;

  constructor(
    private readonly run: RepartitionRunner, private readonly key: string, private readonly from: string, private readonly to: string,
    day: number, private readonly recent?: Recent,
  ) {
    const ofDay = 'toYYYYMMDD(time) = {day:UInt32}';
    this.params = { day, ...recent };
    this.source = `FROM ${from} WHERE ${ofDay}${recent ? ' AND _part IN {parts:Array(String)}' : ''}`;
    // Times far from today go without: not every function of time holds outside 1970..2106.
    const bounded = recent && day > 19700102 && day < 21060101;
    this.target = `FROM ${to} WHERE ${ofDay}${bounded ? ' AND time >= fromUnixTimestamp64Milli({lo:Int64}) AND time <= fromUnixTimestamp64Milli({hi:Int64})' : ''}`;
  }

  private keys(): string {
    const asked = this.recent ? ` AND ${this.key} IN (SELECT ${this.key} ${this.source})` : '';
    return `SELECT k FROM (SELECT ${this.key} AS k, 1 AS n ${this.source} UNION ALL SELECT ${this.key} AS k, -1 AS n ${this.target}${asked})
      GROUP BY k HAVING sum(n) > 0`;
  }

  async count(): Promise<number> {
    const [left] = await this.run.rows<{ n: string | number }>(`SELECT count() AS n FROM (${this.keys()}) ${SPILL}`, this.params);
    return Number(left?.n ?? 0);
  }

  async add(): Promise<void> {
    const cols = await copyColumns(this.run, this.from, this.to);
    const row = `sipHash128(toString(tuple(${cols})))`;
    const ofMissing = `AND ${this.key} IN (${this.keys()})`;
    await this.run.command(
      `INSERT INTO ${this.to} (${cols}) SELECT ${cols} FROM (
         SELECT ${cols}, ${row} AS move_row, row_number() OVER (PARTITION BY move_row) AS move_nth ${this.source} ${ofMissing}
       ) AS old LEFT JOIN (
         SELECT ${row} AS move_row, count() AS move_has ${this.target} ${ofMissing} GROUP BY move_row
       ) AS have ON old.move_row = have.move_row
       WHERE old.move_nth > have.move_has
       ${SPILL}, join_use_nulls = 0, max_threads = 4`,
      this.params,
    );
  }
}

async function tryAcquire(run: RepartitionRunner, table: string): Promise<boolean> {
  try {
    await run.command(`CREATE TABLE ${lockTable(table)} (owner String, beat_at DateTime64(3)) ENGINE = MergeTree ORDER BY beat_at`);
    return true;
  } catch (err) {
    if (/already exists/i.test(String((err as Error)?.message ?? err))) return false;
    throw err;
  }
}

/** Age in ms of the newest heartbeat; a lock without beats ages from its creation. */
async function lockAgeMs(run: RepartitionRunner, table: string): Promise<number> {
  const beats = await run.rows<{ age_ms: string | number }>(
    `SELECT dateDiff('millisecond', max(beat_at), now64(3)) AS age_ms FROM ${lockTable(table)} HAVING count() > 0`,
  );
  if (beats[0]) return Number(beats[0].age_ms);
  const created = await run.rows<{ age_ms: string | number }>(
    `SELECT dateDiff('millisecond', metadata_modification_time, now()) AS age_ms
     FROM system.tables WHERE database = currentDatabase() AND name = {name:String}`,
    { name: lockTable(table) },
  );
  return Number(created[0]?.age_ms ?? 0);
}

async function serverNow(run: RepartitionRunner): Promise<number> {
  const [row] = await run.rows<{ ms: string | number }>('SELECT toUnixTimestamp64Milli(now64(3)) AS ms');
  return Number(row.ms);
}

async function rowsPerDay(run: RepartitionRunner, table: string): Promise<Map<number, number>> {
  const rows = await run.rows<{ d: string | number; n: string | number }>(`SELECT toYYYYMMDD(time) AS d, count() AS n FROM ${table} GROUP BY d ORDER BY d`);
  return new Map(rows.map((r) => [Number(r.d), Number(r.n)]));
}

/** Drops a table of any size: above max_table_size_to_drop (50 GB) ClickHouse refuses, unless told otherwise. */
async function dropTable(run: RepartitionRunner, table: string): Promise<void> {
  const refused = (err: unknown) => {
    if (!/setting|size/i.test(String((err as Error)?.message ?? err))) throw err;
  };
  try {
    return await run.command(`DROP TABLE IF EXISTS ${table} SYNC SETTINGS max_table_size_to_drop = 0, max_partition_size_to_drop = 0`);
  } catch (err) {
    refused(err); // a server without these settings, or one that does not let us change them
  }
  try {
    return await run.command(`DROP TABLE IF EXISTS ${table} SYNC`);
  } catch (err) {
    refused(err);
  }
  const partitions = await run.rows<{ pid: string }>(
    'SELECT DISTINCT partition_id AS pid FROM system.parts WHERE database = currentDatabase() AND table = {name:String} AND active', { name: table },
  );
  for (const { pid } of partitions) await run.command(`ALTER TABLE ${table} DROP PARTITION ID '${pid}'`);
  await run.command(`DROP TABLE IF EXISTS ${table} SYNC`);
}

/** Whether the disk of `table` has room for `share` times the table. */
async function enoughSpace(run: RepartitionRunner, table: string, share: number, log: (m: string) => void): Promise<boolean> {
  const [size] = await run.rows<{ b: string | number }>(
    `SELECT sum(bytes_on_disk) AS b FROM system.parts WHERE database = currentDatabase() AND table = {name:String} AND active`,
    { name: table },
  );
  const [disk] = await run.rows<{ free: string | number }>(
    `SELECT min(free_space) AS free FROM system.disks WHERE name IN (
       SELECT DISTINCT disk_name FROM system.parts WHERE database = currentDatabase() AND table = {name:String} AND active)`,
    { name: table },
  );
  const need = Number(size?.b ?? 0) * share;
  const free = Number(disk?.free ?? 0);
  if (free >= need) return true;
  const gib = (n: number) => (n / 2 ** 30).toFixed(1);
  log(
    `[ClickHouse] Not moving ${table} to its new layout: it needs about ${gib(need)} GiB free, the disk has ${gib(free)} GiB. ` +
    `Everything keeps working on the old layout, at a higher cost. It is tried again later.`,
  );
  return false;
}

/**
 * Moves the table to the current layout if it is not there yet. Safe to call
 * from several processes: one runs the move, the others return at once.
 * Returns true when the table ends up in the current layout; false or an error
 * means to call it again later.
 */
export async function ensureLayout(
  runner: RepartitionRunner,
  spec: RepartitionSpec,
  options: RepartitionOptions = {},
): Promise<boolean> {
  const { table } = spec;
  const o = { ...DEFAULTS, ...options };
  const log = options.log ?? ((m: string) => console.warn(m));
  const next = newTable(table);
  const stage = stageTable(table);
  const done = doneTable(table);
  // Starts the id of every statement of a move, so that a new holder finds those a dead one left running.
  const mark = `logtide-move-${table}-`;
  const run: RepartitionRunner = {
    command: (query, params, signal) => runner.command(query, params, signal, mark + randomUUID()),
    rows: (query, params, signal) => runner.rows(query, params, signal),
  };

  const current = await layoutOf(run, table);
  if (current === null) return false; // created later by the engine
  const pending = await repartitionPending(run, table);
  if (isCurrent(spec, current) && !pending && (await layoutOf(run, next)) === null) return true;

  const [db] = await run.rows<{ engine: string }>('SELECT engine FROM system.databases WHERE name = currentDatabase()');
  if (!pending && db?.engine !== 'Atomic' && db?.engine !== 'Replicated') {
    log(`[ClickHouse] Not moving ${table} to its new layout: the ${db?.engine ?? 'unknown'} database engine cannot EXCHANGE TABLES.`);
    return false;
  }

  if (pending) {
    // Someone else is moving it, or a holder died: take over only a stale lock.
    if ((await lockAgeMs(run, table)) <= o.staleMs) return false;
    await run.command(`DROP TABLE IF EXISTS ${lockTable(table)}`);
  }
  if (!(await tryAcquire(run, table))) return false;

  const owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`.replace(/[^A-Za-z0-9._:-]/g, '_');
  const beat = () => runner.command(`INSERT INTO ${lockTable(table)} (owner, beat_at) SELECT {owner:String}, now64(3)`, { owner });
  const timer = setInterval(() => { beat().catch(() => undefined); }, o.heartbeatMs);
  timer.unref();
  let finished = false;

  /** Before every step: ends a holder that was told to stop, or whose lock was taken over while it could not reach the server. */
  const stillOurs = async () => {
    if (o.stopped?.()) throw new Error(`[ClickHouse] The move of ${table} was stopped; it goes on later.`);
    const [first] = await run.rows<{ owner: string }>(`SELECT owner FROM ${lockTable(table)} ORDER BY beat_at LIMIT 1`);
    if (first?.owner !== owner) throw new Error(`[ClickHouse] Another process took over the move of ${table}.`);
  };
  /** Waits while `busy`, at most `ms`. */
  const whileBusy = async (ms: number, busy: () => Promise<boolean>, what: string) => {
    for (const end = Date.now() + ms; await busy(); await sleep(Math.min(500, ms))) {
      if (Date.now() >= end) throw new Error(`[ClickHouse] Moving ${table} to its new layout: ${what} is still running.`);
      await stillOurs();
    }
  };
  /** A statement goes on in the server when the process that sent it dies, and would add its rows next to ours. */
  const endLeftovers = async () => {
    const left = 'current_database = currentDatabase() AND startsWith(query_id, {mark:String})';
    await whileBusy(o.killWaitMs, async () => {
      const [found] = await run.rows<{ n: string | number }>(`SELECT count() AS n FROM system.processes WHERE ${left}`, { mark });
      if (Number(found.n) === 0) return false;
      // It may not be allowed to, or the statement may not be one that can be killed: then it has to end by itself.
      await runner.command(`KILL QUERY WHERE ${left} ASYNC`, { mark }).catch(() => undefined);
      return true;
    }, 'a statement of an earlier run');
  };
  const discardCopy = async () => {
    // The copy first: a new one never starts from an old list of copied days.
    await dropTable(run, next);
    await dropTable(run, stage);
    await run.command(`DROP TABLE IF EXISTS ${done}`);
  };
  const giveUp = async (reason?: string) => {
    await discardCopy();
    finished = true; // releases the lock, so deletes run
    if (reason) log(`[ClickHouse] Not moving ${table} to its new layout: ${reason}`);
    return false;
  };

  // The list of copied days, with the time each copy began; day 0 holds the last delete the copy has seen.
  const createDone = () => run.command(`CREATE TABLE IF NOT EXISTS ${done} (day UInt32) ENGINE = MergeTree ORDER BY day`)
    .then(() => run.command(`ALTER TABLE ${done} ADD COLUMN IF NOT EXISTS at DateTime64(3) DEFAULT 0, ADD COLUMN IF NOT EXISTS deletes Int64 DEFAULT -1`));
  const copiedDays = async () => new Map((await run.rows<{ day: string | number; s: string | number }>(
    `SELECT day, toUnixTimestamp(max(at)) AS s FROM ${done} WHERE day > 0 GROUP BY day`,
  )).map((r) => [Number(r.day), Number(r.s)]));
  const lastDeleteSeen = async (): Promise<number | null> => {
    const [row] = await run.rows<{ v: string | number }>(`SELECT max(deletes) AS v FROM ${done} WHERE day = 0 HAVING count() > 0`);
    return row ? Number(row.v) : null;
  };

  /** Adds the rows of the parts written since that second, without reading the others. */
  const addRecent = async (from: string, to: string, since: number, skip?: (day: number) => Promise<boolean>) => {
    const written = async () => (await run.rows<{ name: string }>(
      `SELECT name FROM system.parts WHERE database = currentDatabase() AND table = {from:String} AND active AND rows > 0
         AND toUnixTimestamp(modification_time) >= {since:Int64}`, { from, since },
    )).map((p) => p.name);
    let parts = await written();
    for (let i = 0; parts.length > 0 && i < 3; i++) {
      const touched = await run.rows<{ d: string | number; lo: string; hi: string }>(
        `SELECT toYYYYMMDD(time) AS d, toUnixTimestamp64Milli(min(time)) AS lo, toUnixTimestamp64Milli(max(time)) AS hi
         FROM ${from} WHERE _part IN {parts:Array(String)} GROUP BY d ORDER BY d DESC`, { parts },
      );
      for (const { d, lo, hi } of touched) {
        await stillOurs();
        if (!(await skip?.(Number(d)))) await new Missing(run, spec.key, from, to, Number(d), { parts, lo, hi }).add();
      }
      // A part merged away meanwhile may not have been read; its rows are in a newer one.
      const now = await written();
      if (parts.every((name) => now.includes(name))) return;
      parts = now;
    }
  };

  /** Step 4, with the old data in `next`. Rows written since that second may be missing, and are added first. */
  const finishSwapped = async (since?: number) => {
    if ((await layoutOf(run, next)) !== null) { // gone when a run ended right after dropping it
      const now = await serverNow(run);
      await createDone();
      const copied = await copiedDays();
      // A copied day had rows: without any, it was dropped since.
      const dropped = async (day: number) => copied.has(day)
        && (await run.rows(`SELECT 1 AS one FROM ${table} WHERE toYYYYMMDD(time) = {day:UInt32} LIMIT 1`, { day })).length === 0;
      const from = since ?? Math.min(...[...copied.values()].filter((s) => s > 0)) - PART_MARGIN_S;
      if (Number.isFinite(from)) await addRecent(next, table, from, dropped);

      await sleep(o.settleMs);
      await whileBusy(o.insertWaitMs, async () => {
        const [running] = await run.rows<{ n: string | number }>(
          `SELECT count() AS n FROM system.processes
           WHERE current_database = currentDatabase() AND query_kind IN ('Insert', 'AsyncInsertFlush') AND position(query, {table:String}) > 0
             AND toUnixTimestamp64Milli(now64(3)) - elapsed * 1000 <= {now:Int64} + 500`, { table, now },
        );
        return Number(running.n) > 0;
      }, 'an insert that began before the swap');

      for (const day of (await days(run, next)).reverse()) {
        if (await dropped(day)) continue;
        for (let i = 0; ; i++) {
          await stillOurs();
          const missing = new Missing(run, spec.key, next, table, day);
          const keys = await missing.count();
          if (keys === 0) break;
          if (i === 5) throw new Error(`[ClickHouse] Moving ${table} to its new layout: rows of ${keys} key(s) of day ${day} are still missing. Nothing was dropped.`);
          await missing.add();
        }
      }

      // After the last row was added: a delete queued from now on reaches them all by itself.
      const seen = await lastDeleteSeen();
      const deletes = [...(seen === null ? [] : await deletesOf(run, next, seen)), ...(await deletesOf(run, table, -1))];
      await stillOurs();
      for (const command of new Set(deletes.map((m) => m.command))) await run.command(`ALTER TABLE ${table} ${command}`);
      await dropTable(run, next);
    }
    await dropTable(run, stage);
    if (/finished_mutations_to_keep/.test((await layoutOf(run, table))?.engine ?? '')) {
      await run.command(`ALTER TABLE ${table} RESET SETTING finished_mutations_to_keep`);
    }
    await run.command(`DROP TABLE IF EXISTS ${done}`);
  };

  try {
    await beat();
    await stillOurs();
    await endLeftovers();

    const live = (await layoutOf(run, table))!;
    if (!isCurrent(spec, live)) {
      let copy = await layoutOf(run, next);
      if (copy && isDaily(live.partition) && !isCurrent(spec, copy)) {
        // A move of an older version had swapped, to a layout that is old by now: the other table is the old data, maybe with rows the live one lacks.
        for (const statement of spec.upgrade?.(next) ?? []) await run.command(statement);
        await finishSwapped();
        copy = null;
      }

      let seen: number | null = null;
      if (copy && isCurrent(spec, copy)) {
        await createDone();
        seen = await lastDeleteSeen(); // none when an older version began the copy
      }
      if (seen === null) {
        await discardCopy();
        for (const end = Date.now() + o.deleteWaitMs; ; await sleep(Math.min(1_000, o.deleteWaitMs))) {
          await stillOurs();
          const deletes = await deletesOf(run, table, -1);
          if (deletes.every((m) => m.done)) {
            seen = Math.max(0, ...deletes.map((m) => m.version));
            break;
          }
          if (Date.now() >= end) return await giveUp('deletes are still running on it. It is tried again later.');
        }
        if (!(await enoughSpace(run, table, o.freeSpaceFactor, log))) return await giveUp();
        await run.command(spec.ddl(next));
        await createDone();
        await run.command(`INSERT INTO ${done} (day, deletes) SELECT 0, {seen:Int64}`, { seen });
      } else {
        for (const statement of spec.upgrade?.(next) ?? []) await run.command(statement);
      }
      const known = seen;
      const deletedSince = async () => (await deletesOf(run, table, known)).length > 0;
      const DELETED = 'rows were deleted during the copy. It is tried again later.';
      const changedByHand = async () => {
        const changes = await madeByHand(run, spec, table, next);
        return changes.length > 0 ? `it was changed by hand, which the move would lose (${changes.join(', ')}).` : undefined;
      };
      let changed = await changedByHand();
      if (changed) return await giveUp(changed);

      /** Days dropped from the old table since they were copied. */
      const dropGone = async (present: number[], copied: number[]) => {
        for (const day of copied.filter((d) => !present.includes(d))) {
          await run.command(`ALTER TABLE ${done} DELETE WHERE day = {day:UInt32} SETTINGS mutations_sync = 1`, { day });
          await run.command(`ALTER TABLE ${next} DROP PARTITION ID '${day}'`);
        }
      };

      // Step 1. Again, once, for a day that many rows were written to since, and always for one that lost some.
      const cols = await copyColumns(run, table, next);
      for (let round = 0; round < 5; round++) {
        const rows = await rowsPerDay(run, table);
        const there = await rowsPerDay(run, next);
        await dropGone([...rows.keys()], [...there.keys()]);
        const copied = await copiedDays();
        const todo = [...rows.keys()].filter((day) => {
          const missing = rows.get(day)! - (there.get(day) ?? 0);
          return !copied.has(day) || !there.has(day) || missing < 0 || (missing > o.recopyRows && round < 2);
        });
        if (todo.length === 0) break;
        const total = [...rows.values()].reduce((a, b) => a + b, 0);
        let left = todo.reduce((a, day) => a + rows.get(day)!, 0);
        log(`[ClickHouse] Moving ${table} to its new layout (one-time): ${todo.length} day(s) to copy`);

        for (const [i, day] of todo.entries()) {
          await stillOurs();
          if (await deletedSince()) return await giveUp(DELETED);
          if (!(await enoughSpace(run, table, (o.freeSpaceFactor * left) / total, log))) return await giveUp();
          await dropTable(run, stage);
          await run.command(spec.ddl(stage));
          const at = await serverNow(run);
          await run.command(`INSERT INTO ${stage} (${cols}) SELECT ${cols} FROM ${table} WHERE toYYYYMMDD(time) = {day:UInt32}`, { day });
          await stillOurs();
          await run.command(`ALTER TABLE ${next} REPLACE PARTITION ID '${day}' FROM ${stage}`);
          await run.command(`INSERT INTO ${done} (day, at) SELECT {day:UInt32}, fromUnixTimestamp64Milli({at:Int64})`, { day, at });
          left -= rows.get(day)!;
          if ((i + 1) % 10 === 0) log(`[ClickHouse] ${table}: ${i + 1}/${todo.length} days copied`);
        }
      }
      await dropTable(run, stage);

      // Step 2.
      const second = async () => Math.floor((await serverNow(run)) / 1000);
      let since = Math.min(await second(), ...(await copiedDays()).values()) - PART_MARGIN_S;
      const follow = async () => {
        const begun = await second();
        await addRecent(table, next, since);
        since = begun - PART_MARGIN_S;
      };
      for (let i = 0; i < FOLLOW_ROUNDS; i++) {
        const begun = Date.now();
        await follow();
        if (Date.now() - begun <= SHORT_ROUND_MS) break;
      }
      if (options.afterCopy) await options.afterCopy();

      changed = await changedByHand();
      if (changed) return await giveUp(changed);
      // The deletes of the new table are read at the end: the default forgets all but the last 100.
      await run.command(`ALTER TABLE ${next} MODIFY SETTING finished_mutations_to_keep = 100000`);
      await dropGone(await days(run, table), await days(run, next));
      await follow();
      if (await deletedSince()) return await giveUp(DELETED);

      // Step 3.
      await stillOurs();
      await run.command(`EXCHANGE TABLES ${table} AND ${next}`);
      log(`[ClickHouse] ${table} now uses its new layout; adding the rows of the last moment`);
      await finishSwapped(since);
    } else {
      await finishSwapped();
    }
    finished = true;
    log(`[ClickHouse] ${table} moved to its new layout`);
    return true;
  } finally {
    clearInterval(timer);
    // A failed move keeps its lock: deletes stay blocked until a later call goes on with it.
    if (finished) await run.command(`DROP TABLE IF EXISTS ${lockTable(table)}`).catch(() => undefined);
  }
}
