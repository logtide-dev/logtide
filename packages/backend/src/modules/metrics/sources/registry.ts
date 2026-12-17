/**
 * Metric sources registry: which host and service sent which metric, and when
 * (table metric_sources, migration 095).
 *
 * The metrics ingest path calls noteMetricSources after a batch is stored: it
 * only updates a map in memory. A timer writes what changed, new sources
 * within seconds and the last seen time of known ones every few minutes.
 * Readers (snapshot.ts) take the newest minutes from the points themselves, so
 * the delay never shows. A failed write is tried again at the next tick. A
 * process that dies loses what it had not written: the next one to start marks
 * that time as a hole (startMetricSources), which readers take from the points
 * until the worker fills it in, like any time no backend wrote the table for
 * (an older version running for a while).
 */
import { sql, type Transaction } from 'kysely';
import { db } from '../../../database/index.js';
import type { Database } from '../../../database/types.js';
import { STORAGE_ENGINE } from '../../../database/storage-config.js';

/** A source silent for longer than this starts a new row: inside a row there is a point at least this often. */
export const RUN_GAP_MS = 60 * 60_000;
/** How often the last seen time of a known source is written. */
export const SOURCE_WRITE_MS = 4 * 60_000;
export const SOURCE_TICK_MS = 15_000;
/** Upper bound of the map (about 1 KB each); the oldest entries with nothing to write are dropped first. */
export const SOURCE_MAX_ENTRIES = 50_000;
/** Before what a backend that stopped may not have written: a write interval and a tick, with room to spare. */
const HOLE_MARGIN_MS = SOURCE_WRITE_MS + 2 * 60_000;
const WRITE_CHUNK = 1000;
/** Names past this do not fit in an index entry, and no page can open them. */
const MAX_KEY_BYTES = 2000;
/** A broken clock can send years Postgres does not take, and one of them would fail the whole write. */
const MAX_TIME_MS = Date.UTC(2200, 0, 1);

interface PointLike {
  time: Date;
  metricName: string;
  resourceAttributes?: Record<string, unknown>;
}

export interface SourceRun {
  projectId: string;
  host: string;
  service: string;
  metric: string;
  first: number;
  last: number;
}

interface Entry {
  projectId: string;
  host: string;
  service: string;
  metric: string;
  /** Points not written yet, one [first, last] per run, sorted, more than RUN_GAP_MS apart. */
  pending: Array<[number, number]>;
  /** Newest last seen written; -Infinity before the first write. */
  written: number;
  writtenAt: number;
  /** Process time of the last point noted. */
  seenAt: number;
}

const entries = new Map<string, Entry>();
/** Times of points the table cannot hold the name of, not marked as a hole yet. */
let pendingHole: [number, number] | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let writing: Promise<number> | null = null;

/**
 * Text form of an attribute, the one the storage engines compare: strings,
 * small integers and booleans read the same everywhere. Other numbers do not
 * (1e+21 is 1000000000000000000000 in Postgres, 1e-08 in MongoDB): undefined,
 * and the time of those points becomes a hole, read from the points and filled
 * in by the worker with the engine's own text.
 */
export function attrText(value: unknown): string | undefined {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) < 2 ** 31 ? String(value) : Number.isFinite(value) ? undefined : '';
  return '';
}

/** Whether the table can hold this source. */
export function storable(metric: string, host: string, service: string): boolean {
  if (metric === '' || (host === '' && service === '')) return false;
  if (metric.includes('\0') || host.includes('\0') || service.includes('\0')) return false;
  const length = metric.length + host.length + service.length;
  return length * 3 <= MAX_KEY_BYTES || Buffer.byteLength(metric + host + service) <= MAX_KEY_BYTES;
}

/**
 * Adds [first, last] to sorted runs: merged with every run it comes within
 * RUN_GAP_MS of (it can join two), else inserted in place. A binary search,
 * so a batch of many sparse points of one series stays cheap.
 */
export function addRun(runs: Array<[number, number]>, first: number, last: number): void {
  let lo = 0;
  let hi = runs.length;
  // First run that ends at or after first - RUN_GAP_MS.
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (runs[mid][1] < first - RUN_GAP_MS) lo = mid + 1;
    else hi = mid;
  }
  let end = lo;
  while (end < runs.length && runs[end][0] <= last + RUN_GAP_MS) {
    first = Math.min(first, runs[end][0]);
    last = Math.max(last, runs[end][1]);
    end++;
  }
  runs.splice(lo, end - lo, [first, last]);
}

/** Remember who sent the points of a stored batch. Never throws, never waits for the database. */
export function noteMetricSources(records: readonly PointLike[], projectId: string): void {
  try {
    if (!projectId) return;
    const seenAt = Date.now();
    let attrs: Record<string, unknown> | undefined;
    let host: string | undefined = '';
    let service: string | undefined = '';
    for (const r of records) {
      // Points of one resource share the object.
      if (r.resourceAttributes !== attrs) {
        attrs = r.resourceAttributes;
        host = attrText(attrs?.['host.name']);
        service = attrText(attrs?.['service.name']);
      }
      if (host === '' && service === '') continue;
      const ms = r.time instanceof Date ? r.time.getTime() : NaN;
      if (!(ms >= 0 && ms < MAX_TIME_MS)) continue;
      if (host === undefined || service === undefined) {
        pendingHole = pendingHole === null ? [ms, ms] : [Math.min(pendingHole[0], ms), Math.max(pendingHole[1], ms)];
        continue;
      }
      const key = `${projectId}\0${host}\0${service}\0${r.metricName}`;
      let entry = entries.get(key);
      if (!entry) {
        if (!storable(r.metricName, host, service)) continue;
        entry = { projectId, host, service, metric: r.metricName, pending: [], written: -Infinity, writtenAt: -Infinity, seenAt };
        entries.set(key, entry);
      }
      entry.seenAt = seenAt;
      addRun(entry.pending, ms, ms);
    }
    if (entries.size > SOURCE_MAX_ENTRIES) {
      trim();
      if (entries.size > SOURCE_MAX_ENTRIES) void flushMetricSources({ all: true });
    }
    startTimer();
  } catch (error) {
    console.error('[Metrics] sources registry failed:', error);
  }
}

function startTimer(): void {
  if (timer !== null) return;
  timer = setInterval(() => void flushMetricSources(), SOURCE_TICK_MS);
  timer.unref?.();
}

/** Drops entries with nothing to write, oldest first, down to the bound. */
function trim(): void {
  for (const [key, entry] of entries) {
    if (entries.size <= SOURCE_MAX_ENTRIES) return;
    if (entry.pending.length === 0) entries.delete(key);
  }
}

function due(entry: Entry, now: number): boolean {
  if (entry.pending.length === 0) return false;
  if (now - entry.writtenAt >= SOURCE_WRITE_MS) return true;
  // Points that arrived late, or after a silence: not the steady stream the delay is for.
  return entry.pending.length > 1 || entry.pending[0][1] - entry.written >= SOURCE_WRITE_MS || entry.pending[0][0] < entry.written - SOURCE_WRITE_MS;
}

/** Writes what is due (everything with `all`); one write at a time. Never rejects. Returns the runs written. */
export async function flushMetricSources(options: { all?: boolean; now?: number } = {}): Promise<number> {
  while (writing) {
    if (!options.all) return 0;
    await writing;
  }
  writing = write(options.all === true, options.now ?? Date.now()).finally(() => {
    writing = null;
  });
  return writing;
}

async function write(all: boolean, now: number): Promise<number> {
  const taken: Array<{ entry: Entry; runs: Array<[number, number]> }> = [];
  for (const [key, entry] of entries) {
    if (all ? entry.pending.length > 0 : due(entry, now)) {
      taken.push({ entry, runs: entry.pending });
      entry.pending = [];
    } else if (entry.pending.length === 0 && now - entry.seenAt >= RUN_GAP_MS) {
      // Quiet for an hour: whatever comes next starts a new row anyway.
      entries.delete(key);
    }
  }
  let done = 0;
  let count = 0;
  try {
    await heartbeat(now);
    for (; done < taken.length; done += WRITE_CHUNK) {
      const chunk = taken.slice(done, done + WRITE_CHUNK);
      const runs = chunk.flatMap(({ entry, runs }) =>
        runs.map(([first, last]): SourceRun => ({ projectId: entry.projectId, host: entry.host, service: entry.service, metric: entry.metric, first, last })),
      );
      await writeSourceRuns(runs);
      count += runs.length;
      for (const { entry, runs: written } of chunk) {
        entry.writtenAt = now;
        for (const run of written) entry.written = Math.max(entry.written, run[1]);
      }
    }
  } catch (error) {
    // Back in the queue whole, with what arrived meanwhile.
    for (const { entry, runs } of taken.slice(done)) {
      for (const [first, last] of runs) addRun(entry.pending, first, last);
    }
    console.error('[Metrics] sources registry write failed, the next tick tries again:', error);
  }
  trim();
  return count;
}

/** Serializes every writer of the table, across processes. */
async function lock(trx: Transaction<Database>): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtext('metric_sources'))`.execute(trx);
}

/**
 * Writes runs. A source with one run extends the row it touches (RUN_GAP_MS
 * apart at most) or becomes a new row. A source with several (a batch of
 * sparse points, an import) has its rows near them rebuilt from the union, in
 * the same statement. One writer at a time across processes, so two of them
 * never insert the same source twice or wait on each other's rows.
 */
export async function writeSourceRuns(runs: readonly SourceRun[]): Promise<void> {
  const count = new Map<string, number>();
  const keyOf = (r: SourceRun) => `${r.projectId}\0${r.host}\0${r.service}\0${r.metric}`;
  for (const run of runs) count.set(keyOf(run), (count.get(keyOf(run)) ?? 0) + 1);
  const single = runs.filter((r) => count.get(keyOf(r)) === 1);
  const several = runs.filter((r) => count.get(keyOf(r))! > 1);
  for (let i = 0; i < Math.max(single.length, several.length); i += WRITE_CHUNK) {
    const one = single.slice(i, i + WRITE_CHUNK);
    const many = several.slice(i, i + WRITE_CHUNK);
    await db.transaction().execute(async (trx) => {
      await lock(trx);
      if (one.length > 0) await sql`${runsTable(one)}, u AS (
          UPDATE metric_sources m
          SET first_seen_at = least(m.first_seen_at, d.first_at),
              last_seen_at = greatest(m.last_seen_at, d.last_at)
          FROM d
          WHERE m.project_id = d.project_id AND m.host_name = d.host_name
            AND m.service_name = d.service_name AND m.metric_name = d.metric_name
            AND m.last_seen_at >= d.first_at - ${RUN_GAP_MS} * interval '1 millisecond'
            AND m.first_seen_at <= d.last_at + ${RUN_GAP_MS} * interval '1 millisecond'
          RETURNING d.n
        )
        INSERT INTO metric_sources (project_id, host_name, service_name, metric_name, first_seen_at, last_seen_at)
        SELECT d.project_id, d.host_name, d.service_name, d.metric_name, d.first_at, d.last_at
        FROM d JOIN projects p ON p.id = d.project_id
        WHERE NOT EXISTS (SELECT 1 FROM u WHERE u.n = d.n)
      `.execute(trx);
      if (many.length > 0) await sql`${runsTable(many)}, k AS (
          SELECT project_id, host_name, service_name, metric_name, min(first_at) AS lo, max(last_at) AS hi
          FROM d GROUP BY 1, 2, 3, 4
        ), old AS (
          DELETE FROM metric_sources m USING k
          WHERE m.project_id = k.project_id AND m.host_name = k.host_name
            AND m.service_name = k.service_name AND m.metric_name = k.metric_name
            AND m.last_seen_at >= k.lo - ${RUN_GAP_MS} * interval '1 millisecond'
            AND m.first_seen_at <= k.hi + ${RUN_GAP_MS} * interval '1 millisecond'
          RETURNING m.project_id, m.host_name, m.service_name, m.metric_name, m.first_seen_at AS first_at, m.last_seen_at AS last_at
        ), every AS (
          SELECT project_id, host_name, service_name, metric_name, first_at, last_at FROM old
          UNION ALL
          SELECT d.project_id, d.host_name, d.service_name, d.metric_name, d.first_at, d.last_at
          FROM d JOIN projects p ON p.id = d.project_id
        ), marked AS (
          SELECT *, CASE WHEN first_at <= max(last_at) OVER (
                   PARTITION BY project_id, host_name, service_name, metric_name ORDER BY first_at
                   ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                 ) + ${RUN_GAP_MS} * interval '1 millisecond' THEN 0 ELSE 1 END AS starts
          FROM every
        ), grouped AS (
          SELECT *, sum(starts) OVER (
                   PARTITION BY project_id, host_name, service_name, metric_name ORDER BY first_at
                   ROWS UNBOUNDED PRECEDING
                 ) AS run
          FROM marked
        )
        INSERT INTO metric_sources (project_id, host_name, service_name, metric_name, first_seen_at, last_seen_at)
        SELECT project_id, host_name, service_name, metric_name, min(first_at), max(last_at)
        FROM grouped GROUP BY project_id, host_name, service_name, metric_name, run
      `.execute(trx);
    });
  }
}

function runsTable(runs: readonly SourceRun[]) {
  return sql`WITH d AS (
    SELECT * FROM unnest(
      ${runs.map((r) => r.projectId)}::uuid[],
      ${runs.map((r) => r.host)}::text[],
      ${runs.map((r) => r.service)}::text[],
      ${runs.map((r) => r.metric)}::text[],
      ${runs.map((r) => new Date(r.first).toISOString())}::timestamptz[],
      ${runs.map((r) => new Date(r.last).toISOString())}::timestamptz[]
    ) WITH ORDINALITY AS t(project_id, host_name, service_name, metric_name, first_at, last_at, n)
  )`;
}

/** This backend is alive and writing; and the times of points it could not write, as a hole. */
async function heartbeat(now: number): Promise<void> {
  const hole = pendingHole;
  pendingHole = null;
  try {
    const from = hole === null ? null : new Date(hole[0]);
    const to = hole === null ? null : new Date(hole[1]);
    await sql`
      INSERT INTO metric_sources_state (id, engine, heartbeat_at, hole_from, hole_to)
      VALUES (1, ${STORAGE_ENGINE}, ${new Date(now)}, ${from}::timestamptz, ${to}::timestamptz)
      ON CONFLICT (id) DO UPDATE SET
        heartbeat_at = greatest(metric_sources_state.heartbeat_at, excluded.heartbeat_at),
        hole_from = least(metric_sources_state.hole_from, excluded.hole_from),
        hole_to = greatest(metric_sources_state.hole_to, excluded.hole_to)
    `.execute(db);
  } catch (error) {
    if (hole !== null) pendingHole = pendingHole === null ? hole : [Math.min(pendingHole[0], hole[0]), Math.max(pendingHole[1], hole[1])];
    throw error;
  }
}

/**
 * At startup: whatever happened since the last backend that wrote the table
 * was alive may be missing (it died with rows not written, or an older
 * version ran meanwhile). That time is marked as a hole: read from the points
 * until the worker has filled it in. A few minutes after a restart, hours
 * after a downgrade.
 */
export async function startMetricSources(now: number = Date.now()): Promise<void> {
  try {
    await sql`
      UPDATE metric_sources_state
      SET hole_from = least(coalesce(hole_from, heartbeat_at - ${HOLE_MARGIN_MS} * interval '1 millisecond'),
                            heartbeat_at - ${HOLE_MARGIN_MS} * interval '1 millisecond'),
          hole_to = greatest(coalesce(hole_to, ${new Date(now)}), ${new Date(now)})
      WHERE id = 1 AND engine = ${STORAGE_ENGINE} AND covered_from IS NOT NULL AND heartbeat_at IS NOT NULL
    `.execute(db);
    await heartbeat(now);
  } catch (error) {
    console.error('[Metrics] sources registry start failed:', error);
  }
  startTimer();
}

/** Retention: forget what was sent before `cutoff` by these projects (every project when null). */
export async function pruneMetricSources(projectIds: string[] | null, cutoff: Date): Promise<void> {
  if (projectIds !== null && projectIds.length === 0) return;
  // Under the writers' lock: both update the same rows, in different orders.
  await db.transaction().execute(async (trx) => {
    await lock(trx);
    // tenant-scope-ok: the instance wide retention drops the oldest data of every project
    let gone = trx.deleteFrom('metric_sources').where('last_seen_at', '<', cutoff);
    // tenant-scope-ok: same
    let cut = trx.updateTable('metric_sources').set({ first_seen_at: cutoff }).where('first_seen_at', '<', cutoff);
    if (projectIds !== null) {
      gone = gone.where('project_id', 'in', projectIds);
      cut = cut.where('project_id', 'in', projectIds);
    }
    await gone.execute();
    await cut.execute();
  });
}

/** On shutdown: write what is pending and stop the timer. */
export async function stopMetricSources(): Promise<void> {
  if (timer !== null) clearInterval(timer);
  timer = null;
  await flushMetricSources({ all: true });
}

export function metricSourcesSize(): number {
  return entries.size;
}

/** Test hook: forget everything in memory. */
export function resetMetricSources(): void {
  entries.clear();
  pendingHole = null;
}
