/**
 * Log counts per UTC bucket and level, for the charts that add them up into
 * the days of a time zone. Reads the same per-minute volume as the Logs
 * explorer histogram on every engine, so late logs are counted.
 */

import { MAX_HISTOGRAM_BUCKETS, type LogFilterParams } from '@logtide/reservoir';
import type { LogLevel } from '@logtide/shared';
import { db } from '../../database/connection.js';
import { reservoir } from '../../database/reservoir.js';
import { STORAGE_ENGINE } from '../../database/storage-config.js';
import { aggregateCanAnswer, histogramFromAggregate } from './log-volume.js';

export interface LogBucket {
  time: Date;
  total: number;
  byLevel: Partial<Record<LogLevel, number>>;
}

/** Non-empty buckets of `bucketSeconds` over [from, to], both inclusive. */
export async function readLogBuckets(params: {
  projectIds: string[];
  service?: string;
  from: Date;
  to: Date;
  bucketSeconds: number;
}): Promise<LogBucket[]> {
  const { projectIds, service, to, bucketSeconds } = params;
  const step = bucketSeconds * 1000;
  const out: LogBucket[] = [];
  let from = params.from;
  // The histogram has a bucket limit: long ranges are read in pieces cut on bucket edges.
  for (;;) {
    const edge = Math.floor(from.getTime() / step) * step + (MAX_HISTOGRAM_BUCKETS - 1) * step;
    const last = edge >= to.getTime();
    const filter: LogFilterParams = {
      projectId: projectIds,
      ...(service ? { service } : {}),
      from,
      to: last ? to : new Date(edge),
      ...(last ? {} : { toExclusive: true }),
    };
    const result = STORAGE_ENGINE === 'timescale' && aggregateCanAnswer(filter)
      ? await histogramFromAggregate(db, reservoir, filter, bucketSeconds)
      : await reservoir.histogram({ ...filter, bucketSeconds });
    for (const bucket of result.buckets) if (bucket.total > 0) out.push(bucket);
    if (last) return out;
    from = new Date(edge);
  }
}
