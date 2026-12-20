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
//   2. swap   EXCHANGE TABLES: writes and reads move to the new table at once
//   3. delta  rows written to the old table after their day was copied are
//             added: the keys the old table holds more often than the new one,
//             so a row stored twice stays twice, and a repeated run adds
//             nothing. Once before the swap, so that it hides almost nothing,
//             and once after it for the inserts in flight
//   4. check  no such key may be left; then the old table is dropped
//
// One process runs it, under a lock table with a heartbeat (like the traces
// migration). While the lock exists, the engine refuses row deletes on the
// table (retention, project purge), because a row deleted from the old table
// after its day was copied would come back. Those jobs fail and retry on their
// next run. Deletes already queued when a move starts are waited for, since the
// copy does not see them.
//
// The copy needs about the size of the table in free disk space; when the disk
// does not have it the move is skipped with a warning and the table keeps its
// layout, where everything works, only at a higher cost.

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
  /**
   * Idempotent statements (ADD COLUMN IF NOT EXISTS ...) that bring a table of
   * an older layout up to `ddl`. Run on a new table left by an interrupted move
   * of an older version, whose structure must match the stage table for
   * REPLACE PARTITION.
   */
  upgrade?: (name: string) => string[];
}

export interface RepartitionRunner {
  /** `signal` ends the wait, not what the server already does. */
  command(query: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<void>;
  rows<T>(query: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<T[]>;
}

export interface RepartitionOptions {
  heartbeatMs?: number;
  staleMs?: number;
  /** Wait after the swap so inserts buffered for the old table are flushed before the delta. */
  settleMs?: number;
  /** How long to wait for deletes queued before the move; it is put off to the next start when they take longer. */
  deleteWaitMs?: number;
  /** Free space needed, as a multiple of the old table size on disk. */
  freeSpaceFactor?: number;
  log?: (message: string) => void;
  /** Test seam: runs after the copy, before the swap, while the lock is held. */
  afterCopy?: () => Promise<void>;
}

const DEFAULTS = { heartbeatMs: 5_000, staleMs: 60_000, settleMs: 30_000, deleteWaitMs: 10 * 60_000, freeSpaceFactor: 1.2 };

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

/** Physical columns of `from` that `to` does not have: the copy would lose them. */
async function columnsLost(run: RepartitionRunner, from: string, to: string): Promise<string[]> {
  const rows = await run.rows<{ name: string }>(
    `SELECT name FROM system.columns
     WHERE database = currentDatabase() AND table = {from:String} AND default_kind NOT IN ('MATERIALIZED', 'ALIAS')
       AND name NOT IN (SELECT name FROM system.columns WHERE database = currentDatabase() AND table = {to:String})`,
    { from, to },
  );
  return rows.map((r) => r.name);
}

async function unfinishedDeletes(run: RepartitionRunner, table: string): Promise<number> {
  const [row] = await run.rows<{ n: string | number }>(
    `SELECT count() AS n FROM system.mutations
     WHERE database = currentDatabase() AND table = {name:String} AND NOT is_done AND startsWith(command, 'DELETE ')`,
    { name: table },
  );
  return Number(row?.n ?? 0);
}

/** Deletes queued since the copy began, by a process that looked for the lock just before it was taken. */
async function deletesSinceCopy(run: RepartitionRunner, table: string): Promise<number> {
  const [row] = await run.rows<{ n: string | number }>(
    `SELECT count() AS n FROM system.mutations
     WHERE database = currentDatabase() AND table = {name:String} AND startsWith(command, 'DELETE ')
       AND create_time >= (SELECT min(metadata_modification_time) FROM system.tables
                           WHERE database = currentDatabase() AND name = {done:String})`,
    { name: table, done: doneTable(table) },
  );
  return Number(row?.n ?? 0);
}

/** Rows of one day a delta may hold in memory before it goes on on disk. */
const SPILL = 'SETTINGS max_bytes_before_external_group_by = 1000000000';

/** Keys of one day that `from` holds more often than `to`. */
const missingKeysSql = (key: string, from: string, to: string) =>
  `SELECT k FROM (
     SELECT ${key} AS k, 1 AS n FROM ${from} WHERE toYYYYMMDD(time) = {day:UInt32}
     UNION ALL
     SELECT ${key} AS k, -1 AS n FROM ${to} WHERE toYYYYMMDD(time) = {day:UInt32}
   ) GROUP BY k HAVING sum(n) > 0`;

/** Adds to `to` the rows of one day that `from` holds more often. */
async function addMissing(run: RepartitionRunner, spec: RepartitionSpec, from: string, to: string, day: number): Promise<void> {
  const cols = await copyColumns(run, from, to);
  const ofMissing = `WHERE toYYYYMMDD(time) = {day:UInt32} AND ${spec.key} IN (${missingKeysSql(spec.key, from, to)})`;
  const row = `toString(tuple(${cols}))`;
  await run.command(
    `INSERT INTO ${to} (${cols}) SELECT ${cols} FROM (
       SELECT ${cols}, ${row} AS move_row, row_number() OVER (PARTITION BY ${row}) AS move_nth FROM ${from} ${ofMissing}
     ) AS old LEFT JOIN (
       SELECT ${row} AS move_row, count() AS move_has FROM ${to} ${ofMissing} GROUP BY move_row
     ) AS have ON old.move_row = have.move_row
     WHERE old.move_nth > have.move_has
     ${SPILL}, join_use_nulls = 0`,
    { day },
  );
}

async function missingRows(run: RepartitionRunner, spec: RepartitionSpec, from: string, to: string, day: number): Promise<number> {
  const [left] = await run.rows<{ n: string | number }>(
    `SELECT count() AS n FROM (${missingKeysSql(spec.key, from, to)}) ${SPILL}`, { day },
  );
  return Number(left?.n ?? 0);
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

async function enoughSpace(run: RepartitionRunner, table: string, factor: number, log: (m: string) => void): Promise<boolean> {
  const [size] = await run.rows<{ b: string | number }>(
    `SELECT sum(bytes_on_disk) AS b FROM system.parts WHERE database = currentDatabase() AND table = {name:String} AND active`,
    { name: table },
  );
  const [disk] = await run.rows<{ free: string | number }>(
    `SELECT min(free_space) AS free FROM system.disks WHERE name IN (
       SELECT DISTINCT disk_name FROM system.parts WHERE database = currentDatabase() AND table = {name:String} AND active)`,
    { name: table },
  );
  const need = Number(size?.b ?? 0) * factor;
  const free = Number(disk?.free ?? 0);
  if (free >= need) return true;
  const gib = (n: number) => (n / 2 ** 30).toFixed(1);
  log(
    `[ClickHouse] Not moving ${table} to its new layout: it needs about ${gib(need)} GiB free, the disk has ${gib(free)} GiB. ` +
    `Everything keeps working on the old layout, at a higher cost. Free some space and restart to retry.`,
  );
  return false;
}

/**
 * Moves the table to the current layout if it is not there yet. Safe to call
 * from several processes: one runs the move, the others return at once.
 * Returns true when the table ends up in the current layout.
 */
export async function ensureLayout(
  run: RepartitionRunner,
  spec: RepartitionSpec,
  options: RepartitionOptions = {},
): Promise<boolean> {
  const o = { ...DEFAULTS, ...options };
  const log = options.log ?? ((m: string) => console.warn(m));
  const { table } = spec;
  const next = newTable(table);

  const current = await layoutOf(run, table);
  if (current === null) return false; // created later by the engine
  const pending = await repartitionPending(run, table);
  if (isCurrent(spec, current) && !pending && (await layoutOf(run, next)) === null) return true;

  const [db] = await run.rows<{ engine: string }>('SELECT engine FROM system.databases WHERE name = currentDatabase()');
  if (!pending && db?.engine !== 'Atomic' && db?.engine !== 'Replicated') {
    log(`[ClickHouse] Not moving ${table} to its new layout: the ${db?.engine ?? 'unknown'} database engine cannot EXCHANGE TABLES.`);
    return false;
  }
  if (!pending && /\bTTL\b|\bstorage_policy\b/.test(current.engine)) {
    log(`[ClickHouse] Not moving ${table} to its new layout: it has a TTL or a storage policy of its own, which the move would lose.`);
    return false;
  }

  if (pending) {
    // Someone else is moving it, or a holder died: take over only a stale lock.
    if ((await lockAgeMs(run, table)) <= o.staleMs) return false;
    await run.command(`DROP TABLE IF EXISTS ${lockTable(table)}`);
  }
  if (!(await tryAcquire(run, table))) return false;

  const owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`.replace(/[^A-Za-z0-9._:-]/g, '_');
  const beat = () => run.command(`INSERT INTO ${lockTable(table)} (owner, beat_at) SELECT {owner:String}, now64(3)`, { owner });
  const timer = setInterval(() => { beat().catch(() => undefined); }, o.heartbeatMs);
  let finished = false;

  /** Stops a holder whose lock was taken over while it could not reach the server. */
  const stillOurs = async () => {
    const [first] = await run.rows<{ owner: string }>(`SELECT owner FROM ${lockTable(table)} ORDER BY beat_at LIMIT 1`);
    if (first?.owner !== owner) throw new Error(`[ClickHouse] Another process took over the move of ${table}.`);
  };
  const discardCopy = async () => {
    // The copy first: a new one never starts from an old list of copied days.
    await run.command(`DROP TABLE IF EXISTS ${next}`);
    await run.command(`DROP TABLE IF EXISTS ${stageTable(table)}`);
    await run.command(`DROP TABLE IF EXISTS ${doneTable(table)}`);
  };
  const addAll = async (from: string, to: string, order: 'oldest' | 'newest') => {
    const all = await days(run, from);
    for (const day of order === 'oldest' ? all : all.reverse()) {
      await stillOurs();
      await addMissing(run, spec, from, to, day);
    }
  };
  /** Phases 3 and 4, with the old data in `next`. */
  const finishSwapped = async () => {
    const old = (await layoutOf(run, next)) !== null; // gone when a run ended right after dropping it
    if (old) await addAll(next, table, 'newest');
    for (const day of old ? await days(run, next) : []) {
      const left = await missingRows(run, spec, next, table, day);
      if (left > 0) {
        throw new Error(
          `[ClickHouse] Moving ${table} to its new layout: rows of ${left} key(s) of day ${day} are still missing after the delta. ` +
          `Nothing was dropped; restart to retry.`,
        );
      }
    }
    await stillOurs();
    await run.command(`DROP TABLE IF EXISTS ${next}`);
    await run.command(`DROP TABLE IF EXISTS ${doneTable(table)}`);
  };

  try {
    await beat();

    const live = (await layoutOf(run, table))!;
    let copy = await layoutOf(run, next);
    if (copy && !isCurrent(spec, live) && !isCurrent(spec, copy)) {
      // Left by a move of an older version, to a layout that is old by now.
      if (isDaily(live.partition)) {
        // It had swapped: the other table is the old data, maybe with rows the live one lacks.
        for (const statement of spec.upgrade?.(next) ?? []) await run.command(statement);
        await finishSwapped();
      } else {
        await discardCopy();
      }
      copy = null;
    }

    // Phase 1: copy (skipped when a previous run already swapped).
    if (!isCurrent(spec, live)) {
      if (copy === null) {
        for (const until = Date.now() + o.deleteWaitMs; (await unfinishedDeletes(run, table)) > 0; await sleep(Math.min(1_000, o.deleteWaitMs))) {
          if (Date.now() < until) continue;
          log(`[ClickHouse] Not moving ${table} to its new layout yet: deletes are still running on it. The next start tries again.`);
          finished = true;
          return false;
        }
        if (!(await enoughSpace(run, table, o.freeSpaceFactor, log))) {
          finished = true; // nothing started: release the lock so deletes run
          return false;
        }
        await run.command(`DROP TABLE IF EXISTS ${doneTable(table)}`);
        await run.command(spec.ddl(next));
        const lost = await columnsLost(run, table, next);
        if (lost.length > 0) {
          await discardCopy();
          finished = true;
          log(`[ClickHouse] Not moving ${table} to its new layout: it has columns of its own, which the move would lose (${lost.join(', ')}).`);
          return false;
        }
      } else {
        // Left by an interrupted move, maybe of an older version with fewer columns.
        for (const statement of spec.upgrade?.(next) ?? []) await run.command(statement);
      }
      await run.command(`CREATE TABLE IF NOT EXISTS ${doneTable(table)} (day UInt32) ENGINE = MergeTree ORDER BY day`);
      const done = new Set(
        (await run.rows<{ day: string | number }>(`SELECT day FROM ${doneTable(table)}`)).map((r) => Number(r.day)),
      );
      const cols = await copyColumns(run, table, next);
      const todo = (await days(run, table)).filter((d) => !done.has(d));
      log(`[ClickHouse] Moving ${table} to its new layout (one-time): ${todo.length} day(s) to copy`);

      for (const [i, day] of todo.entries()) {
        await stillOurs();
        await run.command(`DROP TABLE IF EXISTS ${stageTable(table)}`);
        await run.command(spec.ddl(stageTable(table)));
        await run.command(
          `INSERT INTO ${stageTable(table)} (${cols}) SELECT ${cols} FROM ${table} WHERE toYYYYMMDD(time) = {day:UInt32}`,
          { day },
        );
        await run.command(`ALTER TABLE ${next} REPLACE PARTITION ID '${day}' FROM ${stageTable(table)}`);
        await run.command(`INSERT INTO ${doneTable(table)} (day) VALUES ({day:UInt32})`, { day });
        if ((i + 1) % 10 === 0) log(`[ClickHouse] ${table}: ${i + 1}/${todo.length} days copied`);
      }
      await run.command(`DROP TABLE IF EXISTS ${stageTable(table)}`);
      await addAll(table, next, 'oldest');
      if (options.afterCopy) await options.afterCopy();

      if ((await deletesSinceCopy(run, table)) > 0) {
        await discardCopy();
        finished = true;
        log(`[ClickHouse] Not moving ${table} to its new layout yet: rows were deleted during the copy. The next start tries again.`);
        return false;
      }

      // Phase 2: swap.
      await stillOurs();
      await run.command(`EXCHANGE TABLES ${table} AND ${next}`);
      log(`[ClickHouse] ${table} now uses its new layout; adding the rows written during the copy`);
      // The last two days at once, before the wait: they hold the rows of the last seconds.
      const recent = await run.rows<{ d: string | number }>('SELECT toYYYYMMDD(now() - toIntervalDay(arrayJoin([0, 1]))) AS d');
      for (const { d } of recent) await addMissing(run, spec, next, table, Number(d));
      await sleep(o.settleMs);
    }

    await finishSwapped();
    finished = true;
    log(`[ClickHouse] ${table} moved to its new layout`);
    return true;
  } finally {
    clearInterval(timer);
    // A failed move keeps its lock: deletes stay blocked until a restart resumes it.
    if (finished) await run.command(`DROP TABLE IF EXISTS ${lockTable(table)}`).catch(() => undefined);
  }
}
