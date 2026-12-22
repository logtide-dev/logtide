/**
 * Logs and error logs of chosen services in 15 minute windows, from the
 * per-minute counts each engine keeps:
 *
 * - TimescaleDB: the `logs_minute_stats` continuous aggregate, one query for
 *   all the services. The reservoir histogram would scan the logs there.
 * - ClickHouse: the reservoir histogram, answered by the minute projection.
 * - MongoDB: the reservoir histogram, answered by the minute counts the worker
 *   refreshes (the last 5 minutes come from the logs).
 *
 * ClickHouse and MongoDB have no grouping by service there: one read per
 * service and 10 days.
 */

import { sql, type Kysely } from 'kysely';
import type { IReservoir } from '@logtide/reservoir';
import { db } from '../../database/index.js';
import { reservoir } from '../../database/reservoir.js';
import { STORAGE_ENGINE } from '../../database/storage-config.js';
import { WINDOW_MS, type Window } from './types.js';

const WINDOW_SECONDS = WINDOW_MS / 1000;
/** The histogram gives at most 1000 buckets: 10 days of windows per read. */
const WINDOWS_PER_READ = 960;
const READS_AT_ONCE = 4;
/**
 * A window is read this long after its end: late batches have landed and the
 * counts of every engine have caught up.
 */
export const SETTLE_MS = 7 * 60 * 1000;

export interface LogWindowsParams {
  projectId: string;
  services: string[];
  /** Both are rounded down to a window boundary; `to` is excluded. */
  from: Date;
  to: Date;
}

export interface LogWindowsSource {
  engine: 'timescale' | 'clickhouse' | 'mongodb';
  db: Kysely<any>;
  reservoir: Pick<IReservoir, 'histogram'>;
}

/** End of the newest window that can be read at `now`. */
export function readableUntil(now: Date): Date {
  return new Date(Math.floor((now.getTime() - SETTLE_MS) / WINDOW_MS) * WINDOW_MS);
}

/**
 * The windows from the first one with a log: what comes before is not a
 * silence, the service did not exist yet or its logs are gone.
 */
export function sinceFirstSeen(windows: Window[]): Window[] {
  const first = windows.findIndex((w) => w.total > 0);
  return first < 0 ? [] : windows.slice(first);
}

/**
 * Every window of the range for every service asked for, zero when it wrote
 * nothing. The caller keeps `from` inside the retention of the logs: deleted
 * logs read as zero.
 */
export async function readLogWindows(
  params: LogWindowsParams,
  source: LogWindowsSource = { engine: STORAGE_ENGINE, db, reservoir },
): Promise<Map<string, Window[]>> {
  const from = Math.floor(params.from.getTime() / WINDOW_MS) * WINDOW_MS;
  const to = Math.floor(params.to.getTime() / WINDOW_MS) * WINDOW_MS;
  const count = Math.max(0, (to - from) / WINDOW_MS);
  const result = new Map<string, Window[]>();
  for (const service of params.services) {
    result.set(
      service,
      Array.from({ length: count }, (_, i) => ({ start: new Date(from + i * WINDOW_MS), total: 0, errors: 0 })),
    );
  }
  if (!count || !result.size) return result;

  const put = (service: string, start: number, total: number, errors: number) => {
    const window = result.get(service)?.[(start - from) / WINDOW_MS];
    if (window) {
      window.total = total;
      window.errors = errors;
    }
  };

  if (source.engine === 'timescale') {
    const rows = await sql<{ service: string; start_s: string; total: string; errors: string }>`
      SELECT service,
             (floor(extract(epoch FROM bucket) / ${sql.lit(WINDOW_SECONDS)}) * ${sql.lit(WINDOW_SECONDS)})::bigint AS start_s,
             SUM(log_count)::bigint AS total,
             COALESCE(SUM(log_count) FILTER (WHERE level IN ('error', 'critical')), 0)::bigint AS errors
      FROM logs_minute_stats
      WHERE project_id = ${params.projectId}::uuid
        AND service = ANY(${[...result.keys()]}::text[])
        AND bucket >= ${new Date(from)} AND bucket < ${new Date(to)}
      GROUP BY 1, 2`.execute(source.db);
    for (const row of rows.rows) put(row.service, Number(row.start_s) * 1000, Number(row.total), Number(row.errors));
    return result;
  }

  const reads: { service: string; from: number; to: number }[] = [];
  for (const service of result.keys()) {
    for (let start = from; start < to; start += WINDOWS_PER_READ * WINDOW_MS) {
      reads.push({ service, from: start, to: Math.min(to, start + WINDOWS_PER_READ * WINDOW_MS) });
    }
  }
  let next = 0;
  const worker = async () => {
    while (next < reads.length) {
      const read = reads[next++];
      const { buckets } = await source.reservoir.histogram({
        projectId: params.projectId,
        service: read.service,
        from: new Date(read.from),
        to: new Date(read.to),
        toExclusive: true,
        bucketSeconds: WINDOW_SECONDS,
      });
      for (const bucket of buckets) {
        put(read.service, bucket.time.getTime(), bucket.total, (bucket.byLevel.error ?? 0) + (bucket.byLevel.critical ?? 0));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READS_AT_ONCE, reads.length) }, worker));
  return result;
}
