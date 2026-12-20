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
// table while the old one keeps serving reads and writes. The old table changes
// all the time (inserts, merges, deletes), so nothing is ever compared with or
// copied from it directly. `base` is a snapshot of it: partitions cloned with
// ATTACH PARTITION ... FROM, which takes no time or space (hard links) and all
// parts of a partition at one instant. Nobody else touches a snapshot, and it
// never merges. What holds throughout is that `copy` has the rows of `base`,
// each as often as `base` has it:
//
//   1. copy    each partition goes into `base`, and from there into `copy`
//   2. follow  a partition whose parts are not those of `base` any more gets a
//              second snapshot, `snap`. The rows `snap` has more often than
//              `base` go to `copy`, and `snap` becomes `base`. Parts that both
//              have are skipped, so this costs what was written since. When
//              rows are gone or were changed (a delete, a dropped partition, an
//              update), the partition is copied again. Until a round is short
//   3. swap    deletes are refused from here on; one more round, the rows are
//              counted, then EXCHANGE TABLES
//   4. finish  the old table gets the rows of inserts that were under way, and
//              no more. They are collected in `delta` as in step 2 and attached
//              to the live table. Deletes that reached either table around the
//              swap are queued again. Only then is the old table dropped
//
// The live table is never compared with anything, so it does not matter what
// clients and retention do to it meanwhile.
//
// Every step is written down in `state`, and the engine calls the move again
// until it is done, so one that died goes on in another process. One process
// works on it, under a lock with a heartbeat. A holder that was only asleep may
// wake up and send what it was about to send: a new holder therefore first
// renames all tables of the move, so late statements find none of them, and
// then ends those already running.
//
// The ClickHouse server may die at any point too, and must not change what the
// tables hold. A part that REPLACE PARTITION or MOVE PARTITION took out of a
// table stays on disk for a while, and comes back to life when the server is
// killed meanwhile. DROP PARTITION leaves an empty part in its place, which
// keeps it dead. So no table of a move gives up parts in any other way
// (replacePartition), and what it did halfway is marked and done again. The last
// rows are the exception, since the live table cannot be put back: each
// partition of them is a single part, added whole or not at all, and it is
// looked for in the live table, which does not merge meanwhile, before it is
// added after a crash.
//
// Deletes are refused only in steps 3 and 4 (retention, project purge); those
// jobs fail and retry on their next run. An update by hand (ALTER TABLE ...
// UPDATE) in the instant of the swap is not repeated, as it may not bear it; the
// log says so.
//
// The copy and the merges of both tables need up to twice the table in free disk
// space. A table that somebody changed by hand, or that does not fit, keeps its
// layout, where everything works, only at a higher cost. So does one whose move
// gets nowhere for hours: it gives the disk space back and begins again later.

import { randomUUID } from 'node:crypto';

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
 *
 * Never ask for `time != x` (nor NOT IN, nor NOT (time = x)): ClickHouse 24.1
 * applies it to the hour, and leaves out all other rows of that hour.
 */
export const SPANS_SORTING_KEY = `project_id, ${SPAN_HOUR_SQL}, trace_id`;
/** Tells the spans apart in a move: a repeated span id is a row of its own. */
export const SPANS_ROW_KEY = '(project_id, trace_id, span_id, time, end_time, ingested_at)';
/** Until 1.9.1. */
export const OLD_SPANS_SORTING_KEY = 'project_id, trace_id, time';

export interface RepartitionSpec {
  /** Table to move, e.g. 'logs'. */
  table: string;
  /** CREATE TABLE statement of the target layout for the given name. */
  ddl: (name: string) => string;
  /** Light expression that tells rows apart; rows that share it are compared whole. */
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
   * Idempotent statements (ADD COLUMN IF NOT EXISTS ...) that give a table of an
   * older layout the columns of `ddl`.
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
  /** Wait after the swap before the old table is looked at for the last time. */
  settleMs?: number;
  /** How long to wait for inserts that began before the swap; then the move fails, and is tried again. */
  insertWaitMs?: number;
  /** How long to wait for a statement of a holder that died to end. */
  killWaitMs?: number;
  /** Free space needed to begin, as a multiple of the table. */
  freeSpaceFactor?: number;
  /** The same for what is left to copy, before every partition. */
  copySpaceFactor?: number;
  /** How long not to begin again after a move that was given up. */
  giveUpMs?: number;
  /** A move that got nowhere this long after a first failure or wait is given up. */
  troubleMs?: number;
  /** Begins nothing: only finishes a move that has swapped, and removes one that has not. */
  finishOnly?: boolean;
  /** Ends the move at its next step; a later call goes on with it. */
  stopped?: () => boolean;
  log?: (message: string) => void;
  /** Test seam: runs after the copy, before the swap. */
  afterCopy?: () => Promise<void>;
  /** How soon the engine looks again at a move that was begun. */
  retryMs?: number;
  /** The same for a table that was not moved. */
  skippedRetryMs?: number;
}

// The space: a copy took up to 1.22 times its table, where old parts had no hourly totals or attribute index, and with
// the merges of both tables under ingest a move took up to 1.57 times more than the table.
const DEFAULTS = {
  heartbeatMs: 5_000, staleMs: 60_000, settleMs: 2_000, insertWaitMs: 5 * 60_000, killWaitMs: 60_000,
  freeSpaceFactor: 2, copySpaceFactor: 1.6, giveUpMs: 24 * 60 * 60_000, troubleMs: 6 * 60 * 60_000,
};
/** Following the writes ends with a round this short, or one hardly shorter than the one before it. */
const SHORT_ROUND_MS = 1_000;
const FOLLOW_ROUNDS = 20;
/** Begins the owner in the lock that stops deletes, to tell it from one of an older version. */
const BLOCKER = 'logtide-move:';
/** With these a table does not merge. No part is this small, and nobody else would think of the number: so it is known for ours. */
const NO_MERGES = ['max_bytes_to_merge_at_max_space_in_pool', 'max_bytes_to_merge_at_min_space_in_pool'];
const STOP_MERGES = `MODIFY SETTING ${NO_MERGES.map((name) => `${name} = 192`).join(', ')}`;
const KEEP_MUTATIONS = 'finished_mutations_to_keep = 100000';

/** The settings of the table that a move gave it, not those of an operator. */
async function settingsOfMove(run: RepartitionRunner, table: string): Promise<string[]> {
  const [row] = await run.rows<{ engine: string }>(
    'SELECT engine_full AS engine FROM system.tables WHERE database = currentDatabase() AND name = {table:String}', { table },
  );
  const settings = (row?.engine.split(/\bSETTINGS\b/)[1] ?? '').split(',').map((x) => x.trim());
  return [KEEP_MUTATIONS, ...NO_MERGES.map((name) => `${name} = 192`)].filter((x) => settings.includes(x)).map((x) => x.split(' ')[0]);
}

// ----------------------------------------------------------------------------
// Names
// ----------------------------------------------------------------------------

/** While it exists deletes are refused, also by 1.6.3 to 1.9.1, whose own move holds it from beginning to end. */
export const lockTable = (table: string) => `${table}_repartition_lock`;
/** The tables of the move of 1.6.3 to 1.9.1. */
export const newTable = (table: string) => `${table}_repartition_new`;
const oldMoveTables = (table: string) => [`${table}_repartition_stage`, `${table}_repartition_done`];

/** Held by the process that works on the move. It does not stop deletes. */
const ownerTable = (table: string) => `${table}_move_lock`;
/** After a move that was given up: when it may begin again. */
const waitTable = (table: string) => `${table}_move_wait`;

/** `left`: the other table of a move of 1.6.3 to 1.9.1. */
type Role = 'copy' | 'base' | 'snap' | 'stage' | 'delta' | 'state' | 'left';
interface Private { name: string; role: Role; uuid: string }

async function privateTables(run: RepartitionRunner, table: string): Promise<Private[]> {
  const rows = await run.rows<{ name: string; uuid: string }>(
    'SELECT name, toString(uuid) AS uuid FROM system.tables WHERE database = currentDatabase() AND startsWith(name, {prefix:String})',
    { prefix: `${table}_move_` },
  );
  return rows.flatMap((r) => {
    const role = /^(copy|base|snap|stage|delta|state|left)_[0-9a-f]+(?:_\d+)?$/.exec(r.name.slice(`${table}_move_`.length))?.[1];
    return role ? [{ ...r, role: role as Role }] : [];
  });
}

async function exists(run: RepartitionRunner, name: string): Promise<boolean> {
  const rows = await run.rows<{ n: string | number }>(
    'SELECT count() AS n FROM system.tables WHERE database = currentDatabase() AND name = {name:String}', { name },
  );
  return Number(rows[0]?.n ?? 0) > 0;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ----------------------------------------------------------------------------
// Layouts
// ----------------------------------------------------------------------------

interface Layout { partition: string; sorting: string }

async function layoutOf(run: RepartitionRunner, table: string): Promise<Layout | null> {
  const rows = await run.rows<Layout>(
    `SELECT partition_key AS partition, sorting_key AS sorting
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

/** True in the last stage of a move of this table, around the swap: deletes must wait. */
export function repartitionPending(run: RepartitionRunner, table: string): Promise<boolean> {
  return exists(run, lockTable(table));
}

/** True from the beginning of a move of this table to its end, also when it was interrupted. */
export async function moveStarted(run: RepartitionRunner, table: string): Promise<boolean> {
  return (await privateTables(run, table)).length > 0 || (await exists(run, ownerTable(table))) || (await repartitionPending(run, table));
}

/** Throws while deletes on the table must wait. */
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

/** What somebody changed on a table, next to `target` in the target layout: the move would lose it. */
async function madeByHand(run: RepartitionRunner, spec: RepartitionSpec, table: string, target: string): Promise<string[]> {
  const definition = async (name: string) => (await run.rows<{ ddl: string; engine: string; sorting: string; partition: string; views: string[] }>(
    `SELECT create_table_query AS ddl, engine_full AS engine, sorting_key AS sorting, partition_key AS partition, dependencies_table AS views
     FROM system.tables WHERE database = currentDatabase() AND name = {name:String}`, { name },
  ))[0];
  const [from, to] = [await definition(table), await definition(target)];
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
  const knownIndexes = [...(await indexes(target)), ...(spec.known?.indexes ?? [])];
  found.push(...(await indexes(table)).filter((i) => !knownIndexes.includes(i)).map((i) => `index ${i.split(' ')[0]}`));

  const columns = async (name: string) => (await run.rows<{ name: string; type: string; codec: string }>(
    `SELECT name, type, compression_codec AS codec FROM system.columns WHERE database = currentDatabase() AND table = {name:String}`, { name },
  )).map((x) => `${x.name} ${x.type.replace(/LowCardinality\((.*)\)/, '$1')} ${x.codec}`);
  const knownColumns = await columns(target);
  found.push(...(await columns(table)).filter((x) => !knownColumns.includes(x)).map((x) => `column ${x.split(' ')[0]}`));
  return found;
}

// ----------------------------------------------------------------------------
// Parts and mutations
// ----------------------------------------------------------------------------

interface Part { name: string; hash: string; bytes: number }

/** Active parts per partition. The hash is of the files: a part keeps it when a partition is cloned into another table. */
async function partsOf(run: RepartitionRunner, table: string): Promise<Map<string, Part[]>> {
  const rows = await run.rows<{ pid: string; name: string; hash: string; bytes: string | number }>(
    `SELECT partition_id AS pid, name, hash_of_all_files AS hash, bytes_on_disk AS bytes FROM system.parts
     WHERE database = currentDatabase() AND table = {table:String} AND active AND rows > 0 ORDER BY partition_id, name`, { table },
  );
  const out = new Map<string, Part[]>();
  for (const r of rows) {
    if (!/^[A-Za-z0-9_-]+$/.test(r.pid)) throw new Error(`[ClickHouse] Unexpected partition ${r.pid} in ${table}`);
    out.set(r.pid, [...(out.get(r.pid) ?? []), { name: r.name, hash: r.hash, bytes: Number(r.bytes) }]);
  }
  return out;
}

/** The parts each side holds alone: those both hold have the same rows. */
function partsApart(a: Part[] = [], b: Part[] = []): { a: string[]; b: string[] } {
  const without = (x: Part[], y: Part[]) => {
    const counts = new Map<string, number>();
    for (const part of y) counts.set(part.hash, (counts.get(part.hash) ?? 0) + 1);
    return x.filter((part) => {
      const n = counts.get(part.hash) ?? 0;
      counts.set(part.hash, n - 1);
      return n <= 0;
    }).map((part) => part.name);
  };
  return { a: without(a, b), b: without(b, a) };
}

/** A command of system.mutations without the parentheses some versions put around it. */
export const bareCommand = (command: string): string => (command.startsWith('(') && command.endsWith(')') ? command.slice(1, -1) : command);

interface Mutation { version: number; command: string; done: boolean }

/** The mutations of a table that change its rows, oldest first: the number in a mutation id grows with every one. */
async function changesOf(run: RepartitionRunner, table: string): Promise<Mutation[]> {
  const rows = await run.rows<{ id: string; command: string; is_done: number }>(
    'SELECT mutation_id AS id, command, is_done FROM system.mutations WHERE database = currentDatabase() AND table = {name:String}', { name: table },
  );
  return rows
    .map((m) => ({ version: Number(/\d+/.exec(m.id)?.[0] ?? 0), command: bareCommand(m.command), done: Number(m.is_done) === 1 }))
    .filter((m) => /^(DELETE|UPDATE) /.test(m.command))
    .sort((a, b) => a.version - b.version);
}

/** A lightweight delete as the ALTER that does the same. */
const asAlter = (command: string): string => command.replace(/^UPDATE _row_exists = 0\b/, 'DELETE');

// ----------------------------------------------------------------------------
// Comparing rows
// ----------------------------------------------------------------------------

/** What a comparison may hold in memory before it goes on on disk. */
const SPILL = 'max_bytes_before_external_group_by = 500000000, max_bytes_before_external_sort = 500000000';

/** The rows `b` holds more often than `a`, two FROM clauses; every read of one of them must see the same rows. */
class Difference {
  constructor(private readonly run: RepartitionRunner, private readonly key: string, private readonly a: string, private readonly b: string, private readonly params: Record<string, unknown>) {}

  private keys(having: string): string {
    return `SELECT k, sum(n) AS s FROM (SELECT ${this.key} AS k, 1 AS n ${this.b} UNION ALL SELECT ${this.key} AS k, -1 AS n ${this.a}) GROUP BY k HAVING ${having}`;
  }

  /** Rows more and rows fewer in `b`. */
  async count(): Promise<{ more: number; fewer: number }> {
    const [row] = await this.run.rows<{ more: string | number; fewer: string | number }>(
      `SELECT sumIf(s, s > 0) AS more, -sumIf(s, s < 0) AS fewer FROM (${this.keys('s != 0')}) SETTINGS ${SPILL}`, this.params,
    );
    return { more: Number(row?.more ?? 0), fewer: Number(row?.fewer ?? 0) };
  }

  async insertInto(table: string, cols: string): Promise<void> {
    const row = `sipHash128(toString(tuple(${cols})))`;
    const ofMissing = `AND ${this.key} IN (SELECT k FROM (${this.keys('s > 0')}))`;
    await this.run.command(
      `INSERT INTO ${table} (${cols}) SELECT ${cols} FROM (
         SELECT ${cols}, ${row} AS move_row, row_number() OVER (PARTITION BY move_row) AS move_nth ${this.b} ${ofMissing}
       ) AS b LEFT JOIN (
         SELECT ${row} AS move_row, count() AS move_has ${this.a} ${ofMissing} GROUP BY move_row
       ) AS a ON b.move_row = a.move_row
       WHERE b.move_nth > a.move_has
       SETTINGS ${SPILL}, join_use_nulls = 0, max_threads = 4`,
      this.params,
    );
  }
}

// ----------------------------------------------------------------------------
// Locks, disk
// ----------------------------------------------------------------------------

async function tryAcquire(run: RepartitionRunner, name: string): Promise<boolean> {
  try {
    await run.command(`CREATE TABLE ${name} (owner String, beat_at DateTime64(3)) ENGINE = MergeTree ORDER BY beat_at`);
    return true;
  } catch (err) {
    if (/already exists/i.test(String((err as Error)?.message ?? err))) return false;
    throw err;
  }
}

/** Age in ms of the newest heartbeat, and whose it is; a lock without beats ages from its creation. Null without the lock. */
async function lockOf(run: RepartitionRunner, name: string): Promise<{ ageMs: number; owner: string } | null> {
  if (!(await exists(run, name))) return null;
  try {
    const [beat] = await run.rows<{ age: string | number; owner: string }>(
      `SELECT dateDiff('millisecond', max(beat_at), now64(3)) AS age, argMax(owner, beat_at) AS owner FROM ${name} HAVING count() > 0`,
    );
    if (beat) return { ageMs: Number(beat.age), owner: beat.owner };
  } catch (err) {
    if (!(await exists(run, name))) return null;
    throw err;
  }
  const [created] = await run.rows<{ age: string | number }>(
    `SELECT dateDiff('millisecond', metadata_modification_time, now()) AS age
     FROM system.tables WHERE database = currentDatabase() AND name = {name:String}`, { name },
  );
  return created ? { ageMs: Number(created.age), owner: '' } : null;
}

async function serverNow(run: RepartitionRunner): Promise<number> {
  const [row] = await run.rows<{ ms: string | number }>('SELECT toUnixTimestamp64Milli(now64(3)) AS ms');
  return Number(row.ms);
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
  for (const pid of (await partsOf(run, table)).keys()) await run.command(`ALTER TABLE ${table} DROP PARTITION ID '${pid}'`);
  await run.command(`DROP TABLE IF EXISTS ${table} SYNC`);
}

const gib = (n: number) => `${(n / 2 ** 30).toFixed(1)} GiB`;

async function freeSpace(run: RepartitionRunner, table: string): Promise<number> {
  const [disk] = await run.rows<{ free: string | number }>(
    `SELECT min(free_space) AS free FROM system.disks WHERE name IN (
       SELECT DISTINCT disk_name FROM system.parts WHERE database = currentDatabase() AND table = {name:String} AND active)`,
    { name: table },
  );
  return Number(disk?.free ?? 0);
}

const bytesOf = (parts: Iterable<Part[]>) => [...parts].flat().reduce((sum, part) => sum + part.bytes, 0);

// ----------------------------------------------------------------------------
// The move
// ----------------------------------------------------------------------------

/** What the move has written down: enough to go on after a crash at any point. */
interface State {
  /** The tables by uuid, which stays with the data through renames and the swap. This one first. */
  self: string;
  old: string;
  copy: string;
  base: string;
  snap: string;
  /** Partitions whose rows are the same in `copy` and `base`, with the last mutation they have seen. */
  clean: Map<string, number>;
  /** Partitions that were copied at least once. */
  copied: Set<string>;
  /** The last mutation of the old table that `copy` has seen, written down right before the swap. */
  swapped: number;
  tail: Tail | null;
  /** When something first went wrong since the move last got on with a partition, in seconds. */
  trouble: number | null;
  finished: boolean;
  /** Number of the last line. */
  last: number;
}

/**
 * A partition copied for the first time is progress, and what went wrong before
 * does not count any more. One that is only brought up to date is not: the
 * partition of today always gets new rows, also in a move that gets nowhere.
 */
function setClean(state: State, pid: string, version: number): void {
  state.clean.set(pid, version);
  if (!state.copied.has(pid)) state.trouble = null;
  state.copied.add(pid);
}

/** Rows of one partition of the old table on their way to the live one. */
interface Tail {
  pid: string;
  /** The table that holds them, by uuid; empty without any. */
  delta: string;
  /** Its parts, one a day, and how many parts with that hash the live table had before. */
  parts: { day: string; hash: string; before: number }[];
}

/**
 * Moves the table to the current layout if it is not there yet. Safe to call
 * from several processes: one runs the move, the others return at once.
 * Returns true when the table ends up in the current layout; false or an error
 * means to call it again later.
 */
export async function ensureLayout(runner: RepartitionRunner, spec: RepartitionSpec, options: RepartitionOptions = {}): Promise<boolean> {
  const o = { ...DEFAULTS, ...options };
  const log = options.log ?? ((m: string) => console.warn(m));
  const { table } = spec;

  const live = await layoutOf(runner, table);
  if (live === null) return false; // created later by the engine
  await addMissingColumns(runner, spec);
  if (!(await moveStarted(runner, table)) && !(await exists(runner, newTable(table)))) {
    if (isCurrent(spec, live)) {
      // Made by a move of an older version that woke up late, and empty.
      for (const name of oldMoveTables(table)) if (await exists(runner, name)) await dropTable(runner, name);
      // Under the lock, where it is sure that they are not of a move that is going on.
      if ((await settingsOfMove(runner, table)).length === 0) return true;
    } else if (o.finishOnly || !(await mayBegin(runner, table, o, log))) {
      return false; // looked at without any lock, so that a table that cannot move costs nobody anything
    }
  }

  const held = await lockOf(runner, ownerTable(table));
  if (held) {
    // Someone else is moving it, or a holder died: take over only a stale lock.
    if (held.ageMs <= o.staleMs) return false;
    await runner.command(`DROP TABLE IF EXISTS ${ownerTable(table)}`);
  }
  if (!(await tryAcquire(runner, ownerTable(table)))) return false;
  return new Move(runner, spec, o, log).go();
}

/**
 * A table that an older version finished moving after this one added its columns
 * to the one before lacks them: reads that name them fail, and ClickHouse drops
 * their values from inserts without a word.
 */
async function addMissingColumns(run: RepartitionRunner, spec: RepartitionSpec): Promise<void> {
  const statements = spec.upgrade?.(spec.table) ?? [];
  const wanted = statements.flatMap((statement) => [...statement.matchAll(/ADD COLUMN IF NOT EXISTS (\w+)/g)].map((m) => m[1]));
  if (wanted.length === 0) return;
  const [row] = await run.rows<{ n: string | number }>(
    'SELECT count() AS n FROM system.columns WHERE database = currentDatabase() AND table = {table:String} AND name IN {wanted:Array(String)}',
    { table: spec.table, wanted },
  );
  if (Number(row.n) < wanted.length) for (const statement of statements) await run.command(statement);
}

async function mayBegin(run: RepartitionRunner, table: string, o: typeof DEFAULTS, log: (m: string) => void): Promise<boolean> {
  const not = (reason: string) => {
    log(`[ClickHouse] Not moving ${table} to its new layout: ${reason}`);
    return false;
  };
  const [db] = await run.rows<{ engine: string }>('SELECT engine FROM system.databases WHERE name = currentDatabase()');
  if (db?.engine !== 'Atomic' && db?.engine !== 'Replicated') return not(`the ${db?.engine ?? 'unknown'} database engine cannot EXCHANGE TABLES.`);
  if (await exists(run, waitTable(table))) {
    const [wait] = await run.rows<{ n: string | number }>(`SELECT count() AS n FROM ${waitTable(table)} WHERE until > now()`);
    if (Number(wait?.n ?? 0) > 0) return false; // said when it gave up
  }
  if ((await changesOf(run, table)).some((m) => !m.done)) return not('deletes are still running on it. It is tried again later.');
  const need = bytesOf((await partsOf(run, table)).values()) * o.freeSpaceFactor;
  const free = await freeSpace(run, table);
  if (need > free) {
    return not(`it needs about ${gib(need)} free, the disk has ${gib(free)}. Everything keeps working on the old layout, at a higher cost. It is tried again later.`);
  }
  // Last, since it reads a column of the whole table.
  const byTime = ['toYYYYMM(time)', DAILY_PARTITION_KEY].includes((await layoutOf(run, table))?.partition.replace(/\s/g, '') ?? '');
  const strays = byTime ? await run.rows<{ pid: string }>(
    `SELECT _partition_id AS pid FROM ${table} WHERE NOT startsWith(toString(toYYYYMMDD(time)), _partition_id) LIMIT 1`,
  ) : [];
  if (strays.length > 0) {
    return not(`the time zone of the server changed since partition ${strays[0].pid} was written, and its rows belong to other days now. It begins once the retention has dropped those days.`);
  }
  return true;
}

/** Thrown by discard() when the tables it was to drop had swapped after all. */
class Swapped extends Error {}

class Move {
  private readonly run: RepartitionRunner;
  private readonly table: string;
  private readonly owner = randomUUID().replace(/-/g, '').slice(0, 12);
  private readonly names = new Map<Role, string>();
  private state: State | null = null;
  private written = 0;
  private renamed = 0;
  /** Whether `delta` was made empty ahead of time. */
  private deltaReady = false;
  /** Whether this move holds the lock that stops deletes. */
  private blocking = false;

  constructor(
    private readonly runner: RepartitionRunner, private readonly spec: RepartitionSpec, private readonly o: typeof DEFAULTS & RepartitionOptions,
    private readonly log: (m: string) => void,
  ) {
    this.table = spec.table;
    // The id of every statement says whose it is, so that a new holder finds those a dead one left running.
    this.run = {
      command: (query, params, signal) => runner.command(query, params, signal, `${this.idPrefix}${this.owner}-${randomUUID()}`),
      rows: (query, params, signal) => runner.rows(query, params, signal),
    };
  }

  private get idPrefix(): string {
    return `logtide-move-${this.table}-`;
  }

  async go(): Promise<boolean> {
    const beat = async () => {
      await this.beat(ownerTable(this.table), this.owner);
      if (this.blocking) await this.beat(lockTable(this.table), BLOCKER + this.owner);
    };
    const timer = setInterval(() => { beat().catch(() => undefined); }, this.o.heartbeatMs);
    timer.unref();
    try {
      await beat();
      return await this.attempt();
    } finally {
      clearInterval(timer);
      // Whatever happened, another call can go on with it at once, unless one already did.
      await this.ours().then(async () => {
        // After the swap deletes wait until the last rows are in place.
        if (this.blocking && !(this.state && (await this.uuidOf(this.table)) === this.state.copy && !this.state.finished)) await this.unblock();
        await this.run.command(`DROP TABLE IF EXISTS ${ownerTable(this.table)}`);
      }).catch(() => undefined);
    }
  }

  private async attempt(): Promise<boolean> {
    let failure: unknown;
    try {
      return await this.work();
    } catch (err) {
      failure = err;
    }
    if (!(failure instanceof Swapped)) {
      if (this.o.stopped?.()) throw failure;
      const swapped = await this.inTrouble(String((failure as Error)?.message ?? failure)).then(() => false, (err) => err instanceof Swapped);
      if (!swapped) throw failure;
    }
    return this.finish(true);
  }

  private beat(lock: string, owner: string): Promise<void> {
    return this.runner.command(`INSERT INTO ${lock} (owner, beat_at) SELECT {owner:String}, now64(3)`, { owner });
  }

  /**
   * Ends a holder whose lock was taken over. It saves work, no more: what keeps
   * such a holder from doing harm is that its tables have new names by then
   * (takeOver), so a statement it sends late finds none of them.
   */
  private async ours(): Promise<void> {
    const [first] = await this.run.rows<{ owner: string }>(`SELECT owner FROM ${ownerTable(this.table)} ORDER BY beat_at LIMIT 1`);
    if (first?.owner !== this.owner) throw new Error(`[ClickHouse] Another process took over the move of ${this.table}.`);
  }

  private async step(): Promise<void> {
    if (this.o.stopped?.()) throw new Error(`[ClickHouse] The move of ${this.table} was stopped; it goes on later.`);
    await this.ours();
  }

  /** Writes down when a move that has not swapped first failed or had to wait, and gives it up when that is long ago. */
  private async inTrouble(reason: string): Promise<void> {
    const { state } = this;
    await this.ours();
    if (!state || state.finished || (await this.uuidOf(this.table)) !== state.old) return;
    const now = Math.floor((await serverNow(this.run)) / 1000);
    if (state.trouble === null) {
      await this.write('trouble', '', String(now));
      state.trouble = now;
    } else if ((now - state.trouble) * 1000 >= this.o.troubleMs) {
      await this.discard();
      await this.giveUpFor(`it got nowhere for ${((now - state.trouble) / 3600).toFixed(1)} hours: ${reason}`);
    }
  }

  /** Waits while `busy`, at most `ms`. */
  private async whileBusy(ms: number, busy: () => Promise<boolean>, what: string): Promise<void> {
    for (const end = Date.now() + ms; await busy(); await sleep(Math.min(500, ms))) {
      if (Date.now() >= end) throw new Error(`[ClickHouse] Moving ${this.table} to its new layout: ${what} is still running.`);
      await this.step();
    }
  }

  private async uuidOf(name: string): Promise<string | undefined> {
    const [row] = await this.run.rows<{ uuid: string }>(
      'SELECT toString(uuid) AS uuid FROM system.tables WHERE database = currentDatabase() AND name = {name:String}', { name },
    );
    return row?.uuid;
  }

  private name(role: Role): string {
    const name = this.names.get(role);
    if (!name) throw new Error(`[ClickHouse] Moving ${this.table} to its new layout: the table "${role}" of the move is missing. Nothing was dropped.`);
    return name;
  }

  private newName(role: Role): string {
    const name = `${this.table}_move_${role}_${this.owner}`;
    this.names.set(role, name);
    return name;
  }

  // --- taking over -----------------------------------------------------------

  /**
   * Makes the tables of the move ours. First they get names only we know, so
   * that nothing an earlier holder still sends can reach them; then the
   * statements it already sent are ended. Only what is there after that counts.
   */
  private async takeOver(): Promise<void> {
    await this.makePrivate();
    const now = await privateTables(this.run, this.table);
    const live = await this.uuidOf(this.table);
    const states: State[] = [];
    for (const t of now.filter((x) => x.role === 'state')) {
      const state = await this.readState(t.name);
      if (state) states.push({ ...state, self: t.uuid });
    }
    // A holder that slept may have left one of its own. What counts is the one the live table belongs to.
    const ours = states.find((x) => x.copy === live) ?? states.find((x) => x.finished)
      ?? states.find((x) => x.old === live && [x.copy, x.base, x.snap].every((uuid) => now.some((t) => t.uuid === uuid)));
    if (ours) {
      this.state = ours;
      this.written = ours.last;
    }
    this.recognise(now);
  }

  /** New names for all tables of the move, and an end to the statements that know them by the old ones, our own included. */
  private async makePrivate(): Promise<void> {
    for (const { name, role } of await privateTables(this.run, this.table)) {
      await this.run.command(`RENAME TABLE ${name} TO ${this.table}_move_${role}_${this.owner}_${this.renamed++}`).catch(async (err) => {
        if (await exists(this.run, name)) throw err; // else its holder has just dropped or renamed it
      });
    }
    await this.endLeftovers();
  }

  /** Finds the tables of the state by their uuids. */
  private recognise(now: Private[]): void {
    const { state } = this;
    if (!state) return;
    const wanted = new Map<string, Role>([[state.base, 'base'], [state.snap, 'snap'], ...(state.tail?.delta ? [[state.tail.delta, 'delta'] as [string, Role]] : [])]);
    // Under the name of the copy there is the old table after the swap.
    for (const t of now) {
      const role = t.uuid === state.copy || t.uuid === state.old ? 'copy' : wanted.get(t.uuid);
      if (role) this.names.set(role, t.name);
    }
    const itself = now.find((t) => t.uuid === state.self);
    if (itself) this.names.set('state', itself.name);
  }

  /** A statement goes on in the server when the process that sent it dies. */
  private async endLeftovers(): Promise<void> {
    // One of ours as well, whose answer got lost.
    const left = 'current_database = currentDatabase() AND startsWith(query_id, {all:String})';
    const params = { all: this.idPrefix };
    await this.whileBusy(this.o.killWaitMs, async () => {
      const [found] = await this.run.rows<{ n: string | number }>(`SELECT count() AS n FROM system.processes WHERE ${left}`, params);
      if (Number(found.n) === 0) return false;
      // It may not be allowed to, or the statement may not be one that can be killed: then it has to end by itself.
      await this.runner.command(`KILL QUERY WHERE ${left} ASYNC`, params).catch(() => undefined);
      return true;
    }, 'a statement of an earlier run');
  }

  private async readState(name: string): Promise<State | null> {
    const rows = await this.run.rows<{ n: string | number; kind: string; part: string; value: string }>(`SELECT n, kind, part, value FROM ${name} ORDER BY n`);
    let state: State | null = null;
    for (const { n, kind, part, value } of rows) {
      if (kind === 'tables') {
        const uuids = value.split(',');
        if (uuids.length !== 4 || uuids.some((uuid) => !uuid)) continue;
        const [old, copy, base, snap] = uuids;
        state = { self: '', old, copy, base, snap, clean: new Map(), copied: new Set(), swapped: 0, tail: null, trouble: null, finished: false, last: 0 };
      }
      if (!state) continue;
      state.last = Number(n);
      if (kind === 'clean') setClean(state, part, Number(value));
      if (kind === 'dirty') state.clean.delete(part);
      if (kind === 'swap') state.swapped = Number(value);
      if (kind === 'tail') state.tail = JSON.parse(value) as Tail;
      if (kind === 'moved') state.tail = null;
      if (kind === 'trouble') state.trouble = Number(value);
      if (kind === 'finished') state.finished = true;
    }
    return state;
  }

  private async write(kind: string, part = '', value = ''): Promise<void> {
    this.written += 1;
    await this.run.command(
      `INSERT INTO ${this.name('state')} (n, kind, part, value) SELECT {n:UInt64}, {kind:String}, {part:String}, {value:String}`,
      { n: this.written, kind, part, value },
    );
  }

  /**
   * Drops the tables of a move that did not swap. A swap may still be on its
   * way, ours whose answer got lost or that of another holder, and under the
   * name of the copy there is the old data after it: so the tables are taken out
   * of its reach first, and only then is it known which is which.
   */
  private async discard(): Promise<void> {
    await this.ours();
    await this.makePrivate();
    const tables = (await privateTables(this.run, this.table)).filter((t) => t.role !== 'left');
    const live = await this.uuidOf(this.table);
    // After the look at them: whoever takes over from here on gives them other names, and the drops below find nothing.
    await this.ours();
    if (this.state && live === this.state.copy) {
      this.names.clear();
      this.deltaReady = false;
      this.recognise(tables);
      throw new Swapped(`[ClickHouse] ${this.table} had already moved to its new layout.`);
    }
    for (const { name, role, uuid } of tables) {
      const layout = await layoutOf(this.run, name);
      if (role === 'copy' && ((layout && !isCurrent(this.spec, layout)) || uuid === this.state?.old)) {
        throw new Error(`[ClickHouse] ${name} holds the data of ${this.table} in its old layout, and nothing says that it was moved. It is left as it is.`);
      }
    }
    for (const { name } of tables) await dropTable(this.run, name);
    this.names.clear();
    this.deltaReady = false;
    this.state = null;
  }

  /**
   * Makes a partition of a table of the move what it is in `from` now. Not with
   * REPLACE PARTITION: see the top of this file. A crash in between leaves
   * nothing or a part of it, so the caller has written down that it is at it.
   */
  private async replacePartition(name: string, pid: string, from: string): Promise<void> {
    await this.dropPartition(name, pid);
    await this.run.command(`ALTER TABLE ${name} ATTACH PARTITION ID '${pid}' FROM ${from}`);
  }

  private async dropPartition(name: string, pid: string): Promise<void> {
    if (!(await partsOf(this.run, name)).has(pid)) return;
    const drop = `ALTER TABLE ${name} DROP PARTITION ID '${pid}'`;
    await this.run.command(`${drop} SETTINGS max_partition_size_to_drop = 0`).catch((err) => {
      if (!/setting/i.test(String((err as Error)?.message ?? err))) throw err;
      return this.run.command(drop);
    });
  }

  // --- the lock that stops deletes ---------------------------------------------

  /** False when a move of an older version holds it. */
  private async block(): Promise<boolean> {
    const held = await lockOf(this.run, lockTable(this.table));
    if (held && !held.owner.startsWith(BLOCKER)) return false;
    if (held) await this.run.command(`DROP TABLE IF EXISTS ${lockTable(this.table)}`);
    if (!(await tryAcquire(this.run, lockTable(this.table)))) return false;
    this.blocking = true;
    await this.beat(lockTable(this.table), BLOCKER + this.owner);
    return true;
  }

  private async unblock(): Promise<void> {
    this.blocking = false;
    await this.run.command(`DROP TABLE IF EXISTS ${lockTable(this.table)}`);
  }

  // --- the stages ------------------------------------------------------------

  private async work(): Promise<boolean> {
    await this.ours();
    await this.takeOver();
    const { state, table, spec, o } = this;

    if (state?.finished) return this.cleanUp();
    if (state) {
      const uuid = await this.uuidOf(table);
      if (uuid === state.copy) return this.finish(true);
      // Somebody replaced the table, or changed its columns: begin again.
      if (uuid !== state.old || !['copy', 'base', 'snap'].every((role) => this.names.has(role as Role)) || !(await this.sameStructure())) await this.discard();
    } else {
      await this.discard();
    }
    if (!(await this.finishOldMove())) return false;

    if (isCurrent(spec, (await layoutOf(this.run, table))!)) {
      await this.discard();
      await this.resetSettings();
      for (const name of [waitTable(table), ...oldMoveTables(table)]) await this.run.command(`DROP TABLE IF EXISTS ${name}`);
      return true;
    }
    if (o.finishOnly) {
      await this.discard();
      return false;
    }
    if (!this.state && !((await mayBegin(this.run, table, o, this.log)) && (await this.begin()))) return false;
    if (!(await this.copyAll())) return false;
    if (!(await this.swap())) return false;
    return this.finish();
  }

  private async begin(): Promise<boolean> {
    const { run, table } = this;
    const copy = this.newName('copy');
    await run.command(this.spec.ddl(copy));
    const changes = await madeByHand(run, this.spec, table, copy);
    if (changes.length > 0) return this.changedByHand(changes);
    // The mutations of the live table are read at the end: the default forgets all but the last 100.
    await run.command(`ALTER TABLE ${copy} MODIFY SETTING ${KEEP_MUTATIONS}`);
    for (const role of ['base', 'snap'] as const) {
      const name = this.newName(role);
      await run.command(`CREATE TABLE ${name} AS ${table}`);
      // Never merged, so every read of a statement sees the same parts.
      await run.command(`ALTER TABLE ${name} ${STOP_MERGES}`);
    }
    await run.command(`CREATE TABLE ${this.newName('state')} (n UInt64, kind String, part String, value String) ENGINE = MergeTree ORDER BY n`);
    const uuids: string[] = [];
    for (const name of [table, copy, this.name('base'), this.name('snap'), this.name('state')]) uuids.push((await this.uuidOf(name)) ?? '');
    await this.step();
    if (uuids.some((uuid) => !uuid)) throw new Error(`[ClickHouse] Moving ${table} to its new layout: somebody took a table of the move away.`);
    const [old, copied, base, snap, self] = uuids;
    await this.write('tables', '', [old, copied, base, snap].join(','));
    this.state = { self, old, copy: copied, base, snap, clean: new Map(), copied: new Set(), swapped: 0, tail: null, trouble: null, finished: false, last: this.written };
    return true;
  }

  private async changedByHand(changes: string[]): Promise<false> {
    await this.discard();
    this.log(`[ClickHouse] Not moving ${this.table} to its new layout: it was changed by hand, which the move would lose (${changes.join(', ')}).`);
    return false;
  }

  /** Columns, indexes, projections and keys of the table, as `base` got them. */
  private async sameStructure(): Promise<boolean> {
    const structure = async (name: string) => {
      const [row] = await this.run.rows<{ q: string }>(
        'SELECT create_table_query AS q FROM system.tables WHERE database = currentDatabase() AND name = {name:String}', { name },
      );
      return row?.q.slice(row.q.indexOf('(')).split(' SETTINGS ')[0];
    };
    return (await structure(this.table)) === (await structure(this.name('base')));
  }

  /** The mutations of the old table: the last one, and the last before which all are done. */
  private async seen(name: string): Promise<{ newest: number; settled: number; running: boolean }> {
    const changes = await changesOf(this.run, name);
    const newest = changes.at(-1)?.version ?? 0;
    const running = changes.find((m) => !m.done);
    return { newest, settled: running ? running.version - 1 : newest, running: running !== undefined };
  }

  /** Brings `copy` up to what the table holds now. False when the disk is too full. */
  private async round(): Promise<boolean> {
    const state = this.state!;
    const seen = await this.seen(this.table); // before the parts: what is done by now is in them
    const [live, base] = [await partsOf(this.run, this.table), await partsOf(this.run, this.name('base'))];
    const differs = (pid: string) => {
      const apart = partsApart(live.get(pid), base.get(pid));
      return apart.a.length + apart.b.length > 0;
    };
    const pids = [...new Set([...live.keys(), ...base.keys(), ...state.clean.keys()])].sort();
    const todo = pids.filter((pid) => !state.clean.has(pid) || differs(pid));
    const fresh = todo.filter((pid) => !state.clean.has(pid));
    if (fresh.length > 0) this.log(`[ClickHouse] Moving ${this.table} to its new layout (one-time): ${fresh.length} partition(s) to copy`);
    for (const [i, pid] of todo.entries()) {
      await this.step();
      const known = state.clean.get(pid);
      if (known !== undefined && live.has(pid) && seen.newest <= known) {
        if (await this.addNew(pid, seen.settled)) continue;
      }
      const left = bytesOf(todo.slice(i).filter((p) => p === pid || !state.clean.has(p)).map((p) => live.get(p) ?? []));
      if (!(await this.roomFor(left))) return false;
      await this.copyPartition(pid, seen.settled, live.has(pid));
      if ((i + 1) % 10 === 0) this.log(`[ClickHouse] ${this.table}: ${i + 1}/${todo.length} partitions copied`);
    }
    return true;
  }

  private async roomFor(bytes: number): Promise<boolean> {
    const { run, table } = this;
    const [need, free] = [bytes * this.o.copySpaceFactor, await freeSpace(run, table)];
    if (free >= need) return true;
    await this.discard();
    await this.giveUpFor(`the disk filled up halfway: the rest needs about ${gib(need)} free, it has ${gib(free)}`);
    return false;
  }

  /** Written to a table, so that no process begins again before; twice as long every time. */
  private async giveUpFor(reason: string): Promise<void> {
    const { run, table } = this;
    await run.command(`CREATE TABLE IF NOT EXISTS ${waitTable(table)} (until DateTime) ENGINE = MergeTree ORDER BY until`);
    const [row] = await run.rows<{ n: string | number }>(`SELECT count() AS n FROM ${waitTable(table)}`);
    const seconds = Math.round(Math.min(this.o.giveUpMs * 2 ** Number(row.n), this.o.giveUpMs * 7) / 1000);
    await run.command(`INSERT INTO ${waitTable(table)} (until) SELECT now() + {seconds:UInt32}`, { seconds });
    this.log(
      `[ClickHouse] Gave up moving ${table} to its new layout (${Number(row.n) + 1} time(s)), ${reason}. The copy was dropped, and everything keeps working on the old layout. ` +
      `It begins again in ${(seconds / 3600).toFixed(1)} hours; drop the table ${waitTable(table)} to have it sooner.`,
    );
  }

  /** Before a partition of `copy` or `base` is touched: whatever happens until it is clean again, it is copied again. */
  private async dirty(pid: string): Promise<void> {
    if (!this.state!.clean.has(pid)) return;
    await this.write('dirty', pid);
    this.state!.clean.delete(pid);
  }

  /** Copies a partition again from the beginning, from a snapshot of it. */
  private async copyPartition(pid: string, version: number, present: boolean): Promise<void> {
    const { run } = this;
    const [copy, base] = [this.name('copy'), this.name('base')];
    await this.dirty(pid);
    if (present) await this.replacePartition(base, pid, this.table);
    else await this.dropPartition(base, pid);
    const days = await run.rows<{ d: string | number; n: string | number }>(
      `SELECT toYYYYMMDD(time) AS d, count() AS n FROM ${base} WHERE _partition_id = {pid:String} GROUP BY d ORDER BY d`, { pid },
    );
    if (days.some(({ d }) => !String(d).startsWith(pid))) {
      await this.discard();
      await this.giveUpFor(`the time zone of the server changed: rows of partition ${pid} belong to other days now`);
      throw new Error(`[ClickHouse] Moving ${this.table} to its new layout: the time zone of the server changed.`);
    }
    for (const { d, n } of days) {
      await this.step();
      const stage = await this.emptyLike('stage', copy);
      const cols = await copyColumns(run, base, stage);
      await run.command(`INSERT INTO ${stage} (${cols}) SELECT ${cols} FROM ${base} WHERE _partition_id = {pid:String} AND toYYYYMMDD(time) = {d:UInt32}`, { pid, d: Number(d) });
      await this.expectRows(stage, Number(n));
      await this.replacePartition(copy, String(d), stage);
    }
    // A day or month: its days begin with it.
    const there = new Set(days.map((x) => String(x.d)));
    for (const day of (await partsOf(run, copy)).keys()) {
      if (day.startsWith(pid) && !there.has(day)) await this.dropPartition(copy, day);
    }
    await this.write('clean', pid, String(version));
    setClean(this.state!, pid, version);
  }

  /** Adds the rows a partition got since its last snapshot. False when it lost some: then it has to be copied again. */
  private async addNew(pid: string, version: number): Promise<boolean> {
    const { run } = this;
    const [copy, base, snap] = [this.name('copy'), this.name('base'), this.name('snap')];
    const delta = await this.newRows(pid, this.table, copy);
    if (delta.fewer > 0) return false;
    await this.dirty(pid);
    if (delta.more > 0) {
      for (const day of (await partsOf(run, this.name('delta'))).keys()) {
        await run.command(`ALTER TABLE ${copy} ATTACH PARTITION ID '${day}' FROM ${this.name('delta')}`);
      }
    }
    await this.replacePartition(base, pid, snap);
    await this.write('clean', pid, String(version));
    setClean(this.state!, pid, version);
    return true;
  }

  /**
   * Puts the rows a partition of `from` got since `base` into `delta`, a table
   * like `like`. Both sides are snapshots that nobody else touches, and parts
   * they share are left out, so this costs what was written or merged since.
   */
  private async newRows(pid: string, from: string, like: string): Promise<{ more: number; fewer: number }> {
    const { run } = this;
    const [base, snap] = [this.name('base'), this.name('snap')];
    await this.replacePartition(snap, pid, from);
    const parts = async () => partsApart((await partsOf(run, base)).get(pid), (await partsOf(run, snap)).get(pid));
    const apart = await parts();
    const difference = new Difference(
      run, this.spec.key, `FROM ${base} WHERE _part IN {a:Array(String)}`, `FROM ${snap} WHERE _part IN {b:Array(String)}`, apart,
    );
    const count = await difference.count();
    if (count.more === 0 || (count.fewer > 0 && from === this.table)) return count;
    const delta = this.deltaReady ? this.name('delta') : await this.emptyLike('delta', like);
    this.deltaReady = false;
    const cols = await copyColumns(run, snap, delta);
    if (apart.a.length === 0) {
      await run.command(`INSERT INTO ${delta} (${cols}) SELECT ${cols} FROM ${snap} WHERE _part IN {b:Array(String)}`, { b: apart.b });
    } else {
      await difference.insertInto(delta, cols);
    }
    await this.expectRows(delta, count.more);
    const after = await parts();
    if (after.a.join() !== apart.a.join() || after.b.join() !== apart.b.join()) {
      throw new Error(`[ClickHouse] Moving ${this.table} to its new layout: somebody changed ${base} or ${snap}.`);
    }
    return count;
  }

  private async emptyLike(role: Role, like: string): Promise<string> {
    const old = this.names.get(role);
    if (old) await dropTable(this.run, old);
    const name = this.newName(role);
    if (old !== name) await dropTable(this.run, name);
    await this.run.command(`CREATE TABLE ${name} AS ${like}`);
    return name;
  }

  private async expectRows(name: string, expected: number): Promise<void> {
    const [row] = await this.run.rows<{ n: string | number }>(`SELECT count() AS n FROM ${name}`);
    if (Number(row.n) !== expected) throw new Error(`[ClickHouse] Moving ${this.table} to its new layout: ${name} holds ${row.n} rows, not ${expected}.`);
  }

  /** Rounds until they get no shorter. False when the move has to go on later. */
  private async follow(): Promise<boolean> {
    for (let i = 0, last = Infinity; i < FOLLOW_ROUNDS; i++) {
      // A round copies again what a delete touched: not while it is at it.
      if (this.state!.clean.size > 0 && (await this.seen(this.table)).running) {
        return this.waitForDelete();
      }
      const begun = Date.now();
      if (!(await this.round())) return false;
      const took = Date.now() - begun;
      if (took <= SHORT_ROUND_MS || took > last * 0.7) break;
      last = took;
    }
    return true;
  }

  /** Steps 1 and 2. */
  private async copyAll(): Promise<boolean> {
    if (!(await this.follow())) return false;
    await this.step();
    await this.audit('keys');
    if (this.o.afterCopy) await this.o.afterCopy();
    return this.follow();
  }

  /** The copy must hold every row of its snapshot as often as that does, no less and no more. */
  private async audit(how: 'keys' | 'rows'): Promise<void> {
    const sum = async (name: string) => {
      const [row] = await this.run.rows<{ n: string; h: string }>(`SELECT count() AS n, ${how === 'keys' ? `sum(sipHash64(${this.spec.key}))` : '0'} AS h FROM ${name}`);
      return `${row.n} ${row.h}`;
    };
    const [copy, base] = [await sum(this.name('copy')), await sum(this.name('base'))];
    if (copy === base) return;
    await this.discard();
    await this.giveUpFor(`the copy does not hold the same rows (${copy.split(' ')[0]}, not ${base.split(' ')[0]})`);
    throw new Error(`[ClickHouse] Moving ${this.table} to its new layout: the copy did not hold the same rows and was dropped.`);
  }

  /** Step 3. False when the move has to go on later. */
  private async swap(): Promise<boolean> {
    const { run, table } = this;
    const copy = this.name('copy');
    if (!(await this.sameStructure())) {
      const changes = await madeByHand(run, this.spec, table, copy);
      if (changes.length > 0) return this.changedByHand(changes);
      await this.discard(); // columns of a newer version: begin again with them
      return false;
    }
    const changes = await madeByHand(run, this.spec, table, copy);
    if (changes.length > 0) return this.changedByHand(changes);

    if (!(await this.block())) return false;
    // Ahead of time, so that the last rows are missing from the live table for as short as possible.
    await this.prepareDelta(copy);
    await run.command(`ALTER TABLE ${copy} ${STOP_MERGES}`);
    for (let i = 0; i < FOLLOW_ROUNDS; i++) {
      const before = await this.seen(table);
      if (before.running) break;
      if (!(await this.round())) return false;
      const after = await this.seen(table);
      if (after.running || after.newest !== before.newest) continue;
      await this.audit('rows');
      await this.prepareDelta(copy);
      for (const pid of (await partsOf(run, this.name('snap'))).keys()) await this.dropPartition(this.name('snap'), pid);
      await this.write('swap', '', String(after.newest));
      this.state!.swapped = after.newest;
      await this.step();
      await run.command(`EXCHANGE TABLES ${table} AND ${copy}`);
      this.log(`[ClickHouse] ${table} now uses its new layout; adding the rows of the last moment`);
      return true;
    }
    return this.waitForDelete();
  }

  private async waitForDelete(): Promise<false> {
    this.log(`[ClickHouse] The move of ${this.table} waits for a delete to end.`);
    await this.inTrouble('a delete does not end');
    return false;
  }

  /** An empty table for the last rows. Its parts are of the wide kind, which small inserts never write: so they are told from those of a client that sends the same rows. */
  private async prepareDelta(like: string): Promise<void> {
    if (this.deltaReady) return;
    const delta = await this.emptyLike('delta', like);
    await this.run.command(`ALTER TABLE ${delta} MODIFY SETTING min_bytes_for_wide_part = 0, min_rows_for_wide_part = 0`);
    this.deltaReady = true;
  }

  /**
   * Step 4: the table is the copy, and the name of the copy is the old table,
   * which gets no new rows any more. `again`: after a run that ended in here.
   */
  private async finish(again = false): Promise<boolean> {
    const { run, table, o } = this;
    const state = this.state!;
    const old = this.name('copy');
    if ((await this.uuidOf(old)) !== state.old) throw new Error(`[ClickHouse] Moving ${table} to its new layout: the old table is missing. Nothing was dropped.`);
    const now = await serverNow(run);
    if (!this.blocking) await this.block();
    if (again) {
      if (state.tail) {
        // A newer version may have added columns to the live table since.
        if (state.tail.delta) for (const statement of this.spec.upgrade?.(this.name('delta')) ?? []) await run.command(statement);
        await this.attachTail(state.tail, true);
      }
      await run.command(`ALTER TABLE ${table} ${STOP_MERGES}`);
    }
    await this.addTails(old);
    await this.mergeAgain();

    await sleep(o.settleMs);
    await this.whileBusy(o.insertWaitMs, async () => {
      const [running] = await run.rows<{ n: string | number }>(
        `SELECT count() AS n FROM system.processes
         WHERE current_database = currentDatabase() AND query_kind IN ('Insert', 'AsyncInsertFlush') AND position(query, {table:String}) > 0
           AND NOT startsWith(query_id, {ours:String}) AND toUnixTimestamp64Milli(now64(3)) - elapsed * 1000 <= {now:Int64} + 500`,
        { table, now, ours: this.idPrefix },
      );
      return Number(running.n) > 0;
    }, 'an insert that began before the swap');
    if ((await this.tails(old)).length > 0) {
      await run.command(`ALTER TABLE ${table} ${STOP_MERGES}`);
      await this.addTails(old);
      await this.mergeAgain();
    }

    // After the last row was added: a delete from now on reaches them all by itself. One before the swap may have come too late for the copy.
    const daily = isDaily((await layoutOf(run, old))?.partition ?? null);
    const late = (await changesOf(run, old)).filter((m) => m.version > state.swapped)
      .map((m) => (daily ? m.command : m.command.replace(/ IN PARTITION ID '[^']*'/, ''))); // the live table has no such partition
    const missed = [...late, ...(await changesOf(run, table)).map((m) => m.command)].map(asAlter);
    for (const command of new Set(missed)) if (command.startsWith('DELETE ')) await run.command(`ALTER TABLE ${table} ${command}`);
    for (const command of new Set(late.map(asAlter))) {
      if (!command.startsWith('DELETE ')) this.log(`[ClickHouse] An update of ${table} came in the instant it moved to its new layout and has no effect; run it again: ${command}`);
    }

    await this.step();
    if ((await this.uuidOf(table)) !== state.copy || (await this.uuidOf(old)) !== state.old) {
      throw new Error(`[ClickHouse] Moving ${table} to its new layout: somebody replaced a table of the move. Nothing was dropped.`);
    }
    await this.write('finished');
    state.finished = true;
    await this.unblock();
    return this.cleanUp();
  }

  private async mergeAgain(): Promise<void> {
    await this.run.command(`ALTER TABLE ${this.table} RESET SETTING ${NO_MERGES.join(', ')}`);
  }

  /** Partitions of the old table that changed since their last snapshot, the newest first. */
  private async tails(old: string): Promise<string[]> {
    const [now, base] = [await partsOf(this.run, old), await partsOf(this.run, this.name('base'))];
    return [...now.keys()].sort().reverse().filter((pid) => {
      const apart = partsApart(now.get(pid), base.get(pid));
      return apart.a.length + apart.b.length > 0;
    });
  }

  /** Adds what the old table got since its last snapshot to the live one, which must not merge meanwhile. */
  private async addTails(old: string): Promise<void> {
    const { run, table } = this;
    for (const pid of await this.tails(old)) {
      await this.step();
      await this.prepareDelta(table);
      const { more } = await this.newRows(pid, old, table);
      const tail: Tail = { pid, delta: '', parts: [] };
      if (more > 0) {
        const delta = this.name('delta');
        tail.delta = (await this.uuidOf(delta))!;
        for (const [day, parts] of await partsOf(run, delta)) if (parts.length > 1) await run.command(`OPTIMIZE TABLE ${delta} PARTITION ID '${day}' FINAL`);
        for (const [day, parts] of await partsOf(run, delta)) {
          if (parts.length > 1) throw new Error(`[ClickHouse] Moving ${table} to its new layout: the last rows of day ${day} are in ${parts.length} parts.`);
          tail.parts.push({ day, hash: parts[0].hash, before: await this.partsWith(parts[0].hash) });
        }
      }
      await this.write('tail', pid, JSON.stringify(tail));
      this.state!.tail = tail;
      await this.attachTail(tail, false);
    }
  }

  /** How many parts of the live table have these files, those replaced since included. */
  private async partsWith(hash: string): Promise<number> {
    const [row] = await this.run.rows<{ n: string | number }>(
      'SELECT count() AS n FROM system.parts WHERE database = currentDatabase() AND table = {table:String} AND rows > 0 AND hash_of_all_files = {hash:String}',
      { table: this.table, hash },
    );
    return Number(row.n);
  }

  /** `again`: some of it may have been done. */
  private async attachTail(tail: Tail, again: boolean): Promise<void> {
    const { run, table } = this;
    if (tail.delta) {
      const delta = this.name('delta');
      if ((await this.uuidOf(delta)) !== tail.delta) throw new Error(`[ClickHouse] Moving ${table} to its new layout: the last rows are missing. Nothing was dropped.`);
      for (const { day, hash, before } of tail.parts) {
        if (again && (await this.partsWith(hash)) > before) continue;
        await run.command(`ALTER TABLE ${table} ATTACH PARTITION ID '${day}' FROM ${delta}`);
      }
    }
    await this.replacePartition(this.name('base'), tail.pid, this.name('snap'));
    await this.write('moved', tail.pid);
    this.state!.tail = null;
  }

  private async resetSettings(): Promise<void> {
    const ours = await settingsOfMove(this.run, this.table);
    if (ours.length > 0) await this.run.command(`ALTER TABLE ${this.table} RESET SETTING ${ours.join(', ')}`);
  }

  /** Only after "finished" was written down. The table that says so goes last. */
  private async cleanUp(): Promise<boolean> {
    const { run, table } = this;
    const tables = await privateTables(run, table);
    const state = this.name('state');
    for (const { name } of tables.filter((t) => t.name !== state && t.role !== 'left')) await dropTable(run, name);
    await this.resetSettings();
    for (const name of [waitTable(table), ...oldMoveTables(table)]) await run.command(`DROP TABLE IF EXISTS ${name}`);
    // Left by a holder that died in between, or brought back by one that slept.
    const held = await lockOf(run, lockTable(table));
    if (held?.owner.startsWith(BLOCKER)) await this.unblock();
    await dropTable(run, state);
    this.log(`[ClickHouse] ${table} moved to its new layout`);
    return this.finishOldMove(); // a process of an older version may have woken up meanwhile
  }

  // --- a move of 1.6.3 to 1.9.1 ------------------------------------------------

  /** Ends what is left of one. False while it is still running. */
  private async finishOldMove(): Promise<boolean> {
    const { run, table, o } = this;
    const held = await lockOf(run, lockTable(table));
    if (held?.owner.startsWith(BLOCKER)) await this.unblock(); // of a move like this one, not in its last stage any more
    else if (held && held.ageMs <= o.staleMs) return false;

    // Out of reach first: a process of the older version may only be asleep, and about to swap. Only then is it known which table is which.
    if (await exists(run, newTable(table))) await run.command(`RENAME TABLE ${newTable(table)} TO ${table}_move_left_${this.owner}`);
    const left = (await privateTables(run, table)).filter((t) => t.role === 'left');
    const old = held !== null && !held.owner.startsWith(BLOCKER);
    if (left.length === 0 && !old) return true;

    if (old) await run.command(`DROP TABLE IF EXISTS ${lockTable(table)}`);
    if (!(await this.block())) return false;
    await this.whileBusy(o.insertWaitMs, async () => {
      const [running] = await run.rows<{ n: string | number }>(
        `SELECT count() AS n FROM system.processes WHERE current_database = currentDatabase() AND query_kind IN ('Insert', 'Alter', 'Rename')
           AND position(query, {prefix:String}) > 0 AND position(query, {lock:String}) = 0 AND NOT startsWith(query_id, {ours:String})`,
        { prefix: `${table}_repartition_`, lock: lockTable(table), ours: this.idPrefix },
      );
      return Number(running.n) > 0;
    }, 'a statement of the move of an older version');

    for (const { name } of left) {
      // Monthly still: that move had not swapped, and the other table is the copy it was making. Else it may be the old data, with rows the live table lacks.
      if (isDaily((await layoutOf(run, table))!.partition)) await this.addRowsOf(name);
      else if (!isDaily((await layoutOf(run, name))!.partition)) throw new Error(`[ClickHouse] ${name} and ${table} are both partitioned by month. Nothing was dropped.`);
      await dropTable(run, name);
    }
    for (const name of oldMoveTables(table)) await dropTable(run, name);
    await this.unblock();
    return true;
  }

  /** Adds the rows `from` holds more often than the live table. */
  private async addRowsOf(from: string): Promise<void> {
    const { run, table } = this;
    for (const statement of this.spec.upgrade?.(from) ?? []) await run.command(statement);
    const cols = await copyColumns(run, from, table);
    const days = await run.rows<{ d: string | number }>(`SELECT DISTINCT toYYYYMMDD(time) AS d FROM ${from} ORDER BY d DESC`);
    for (const { d } of days) {
      for (let i = 0; ; i++) {
        await this.step();
        const ofDay = 'WHERE toYYYYMMDD(time) = {d:UInt32}';
        const difference = new Difference(run, this.spec.key, `FROM ${table} ${ofDay}`, `FROM ${from} ${ofDay}`, { d: Number(d) });
        const { more } = await difference.count();
        if (more === 0) break;
        if (i === 5) throw new Error(`[ClickHouse] Moving ${table} to its new layout: ${more} row(s) of day ${d} are still missing. Nothing was dropped.`);
        await difference.insertInto(table, cols);
      }
    }
  }
}
