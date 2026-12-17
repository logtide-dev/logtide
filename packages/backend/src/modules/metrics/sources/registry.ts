/**
 * Metric sources registry: which host and service sent which metric, and when
 * (table metric_sources, migration 095).
 *
 * The metrics ingest path calls noteMetricSources after a batch is stored: it
 * only updates a map in memory. A timer writes what changed, new sources
 * within seconds and the last seen time of known ones every few minutes.
 * Readers (snapshot.ts) take the newest minutes from the points themselves, so
 * the delay never shows. A failed write is tried again at the next tick; a
 * process that dies loses at most what it had not written, and the next batch
 * of the same source closes that hole (rows grow over gaps up to RUN_GAP_MS).
 */
import { sql } from 'kysely';
import { db } from '../../../database/index.js';

/** A source silent for longer than this starts a new row: inside a row there is a point at least this often. */
export const RUN_GAP_MS = 60 * 60_000;
/** How often the last seen time of a known source is written. */
export const SOURCE_WRITE_MS = 4 * 60_000;
export const SOURCE_TICK_MS = 15_000;
/** Upper bound of the map; the oldest entries are dropped first. */
export const SOURCE_MAX_ENTRIES = 200_000;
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
  /** Points not written yet, one [first, last] per run. */
  pending: Array<[number, number]>;
  /** Newest last seen written; -Infinity before the first write. */
  written: number;
  writtenAt: number;
}

const entries = new Map<string, Entry>();
let timer: ReturnType<typeof setInterval> | null = null;
let writing: Promise<number> | null = null;

/** Text form of an attribute, the one the storage engines compare: strings, numbers and booleans. */
function attrText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return '';
}

/** Whether the table can hold this source. */
export function storable(metric: string, host: string, service: string): boolean {
  if (metric === '' || (host === '' && service === '')) return false;
  if (metric.includes('\0') || host.includes('\0') || service.includes('\0')) return false;
  const length = metric.length + host.length + service.length;
  return length * 3 <= MAX_KEY_BYTES || Buffer.byteLength(metric + host + service) <= MAX_KEY_BYTES;
}

/** Adds a point to the pending runs of an entry, out of order points included. */
function addPoint(pending: Array<[number, number]>, ms: number): void {
  for (let i = pending.length - 1; i >= 0; i--) {
    const run = pending[i];
    if (ms >= run[0] - RUN_GAP_MS && ms <= run[1] + RUN_GAP_MS) {
      if (ms < run[0]) run[0] = ms;
      if (ms > run[1]) run[1] = ms;
      return;
    }
  }
  pending.push([ms, ms]);
}

/** Remember who sent the points of a stored batch. Never throws, never waits for the database. */
export function noteMetricSources(records: readonly PointLike[], projectId: string): void {
  try {
    if (!projectId) return;
    let attrs: Record<string, unknown> | undefined;
    let host = '';
    let service = '';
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
      const key = `${projectId}\0${host}\0${service}\0${r.metricName}`;
      let entry = entries.get(key);
      if (!entry) {
        if (!storable(r.metricName, host, service)) continue;
        entry = { projectId, host, service, metric: r.metricName, pending: [], written: -Infinity, writtenAt: -Infinity };
        entries.set(key, entry);
      }
      addPoint(entry.pending, ms);
    }
    if (entries.size > SOURCE_MAX_ENTRIES) evict();
    if (timer === null) {
      timer = setInterval(() => void flushMetricSources(), SOURCE_TICK_MS);
      timer.unref?.();
    }
  } catch (error) {
    console.error('[Metrics] sources registry failed:', error);
  }
}

/** Entries with nothing to write go first; the others are only written earlier than due. */
function evict(): void {
  for (const [key, entry] of entries) {
    if (entries.size <= SOURCE_MAX_ENTRIES) return;
    if (entry.pending.length === 0) entries.delete(key);
  }
  void flushMetricSources({ all: true });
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
  for (const entry of entries.values()) {
    if (!(all ? entry.pending.length > 0 : due(entry, now))) continue;
    taken.push({ entry, runs: entry.pending });
    entry.pending = [];
  }
  if (taken.length === 0) return 0;
  let done = 0;
  let count = 0;
  try {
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
    // Back in the queue with what arrived meanwhile.
    for (const { entry, runs } of taken.slice(done)) {
      for (const [first, last] of runs) {
        addPoint(entry.pending, first);
        addPoint(entry.pending, last);
      }
    }
    console.error('[Metrics] sources registry write failed, the next tick tries again:', error);
  }
  return count;
}

/**
 * Writes runs: each one extends the row it touches (RUN_GAP_MS apart at most)
 * or becomes a new one. One writer at a time across processes, so two of them
 * never insert the same source twice or wait on each other's rows.
 */
export async function writeSourceRuns(runs: readonly SourceRun[]): Promise<void> {
  // Runs of one source go in separate statements: an UPDATE applies only one of them to a row.
  const rounds: SourceRun[][] = [];
  const seen = new Map<string, number>();
  for (const run of runs) {
    const key = `${run.projectId}\0${run.host}\0${run.service}\0${run.metric}`;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    (rounds[n] ??= []).push(run);
  }
  for (const round of rounds) {
    for (let i = 0; i < round.length; i += WRITE_CHUNK) {
      const chunk = round.slice(i, i + WRITE_CHUNK);
      await db.transaction().execute(async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtext('metric_sources'))`.execute(trx);
        await sql`
          WITH d AS (
            SELECT * FROM unnest(
              ${chunk.map((r) => r.projectId)}::uuid[],
              ${chunk.map((r) => r.host)}::text[],
              ${chunk.map((r) => r.service)}::text[],
              ${chunk.map((r) => r.metric)}::text[],
              ${chunk.map((r) => new Date(r.first).toISOString())}::timestamptz[],
              ${chunk.map((r) => new Date(r.last).toISOString())}::timestamptz[]
            ) WITH ORDINALITY AS t(project_id, host_name, service_name, metric_name, first_at, last_at, n)
          ), u AS (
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
      });
    }
  }
}

/** Retention: forget what was sent before `cutoff` by these projects (every project when null). */
export async function pruneMetricSources(projectIds: string[] | null, cutoff: Date): Promise<void> {
  if (projectIds !== null && projectIds.length === 0) return;
  // tenant-scope-ok: the instance wide retention drops the oldest data of every project
  let gone = db.deleteFrom('metric_sources').where('last_seen_at', '<', cutoff);
  // tenant-scope-ok: same
  let cut = db.updateTable('metric_sources').set({ first_seen_at: cutoff }).where('first_seen_at', '<', cutoff);
  if (projectIds !== null) {
    gone = gone.where('project_id', 'in', projectIds);
    cut = cut.where('project_id', 'in', projectIds);
  }
  await gone.execute();
  await cut.execute();
}

/** On shutdown: write what is pending and stop the timer. */
export async function stopMetricSources(): Promise<void> {
  if (timer !== null) clearInterval(timer);
  timer = null;
  await flushMetricSources({ all: true });
}

/** Test hook: forget everything in memory. */
export function resetMetricSources(): void {
  entries.clear();
}
