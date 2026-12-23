import { dayIndex, timeSeriesBucketSeconds, type ZonedDays } from '@logtide/shared';

/** Most buckets one trace volume request may need. */
export const TRACE_VOLUME_MAX_BUCKETS = 1000;

export interface TraceVolumePoint {
  /** ISO start of the bucket (UTC). */
  time: string;
  total: number;
  errors: number;
  /** Daily points only: the zone whose day this is. */
  dayZone?: string;
  /** The first day, when the range starts inside it. */
  partial?: true;
}

export interface TraceVolumePlan {
  bucketSeconds: number;
  /** Buckets from the one holding `from` to the one holding `to`. */
  bucketCount: number;
}

/** Bucket size and bucket count of a volume range, both ends inclusive. */
export function planTraceVolume(from: Date, to: Date): TraceVolumePlan {
  const bucketSeconds = timeSeriesBucketSeconds(to.getTime() - from.getTime());
  const stepMs = bucketSeconds * 1000;
  const bucketCount = Math.floor(to.getTime() / stepMs) - Math.floor(from.getTime() / stepMs) + 1;
  return { bucketSeconds, bucketCount };
}

/**
 * Fills the gaps of the non-empty buckets the reservoir returns: one point
 * per bucket from the bucket holding `from` to the one holding `to`, bucket
 * starts floored to the bucket size. Rows outside that range are dropped.
 */
export function zeroFillVolume(
  rows: Array<{ time: Date; total: number; errors: number }>,
  from: Date,
  to: Date,
  bucketSeconds: number
): TraceVolumePoint[] {
  const stepMs = bucketSeconds * 1000;
  const byStart = new Map<number, { total: number; errors: number }>();
  for (const row of rows) byStart.set(row.time.getTime(), { total: row.total, errors: row.errors });

  const out: TraceVolumePoint[] = [];
  const last = Math.floor(to.getTime() / stepMs) * stepMs;
  for (let t = Math.floor(from.getTime() / stepMs) * stepMs; t <= last; t += stepMs) {
    const row = byStart.get(t);
    out.push({ time: new Date(t).toISOString(), total: row?.total ?? 0, errors: row?.errors ?? 0 });
  }
  return out;
}

/** Hourly rows added up into the days of a zone, one point per day, zero filled. */
export function foldVolumeDays(
  rows: Array<{ time: Date; total: number; errors: number }>,
  days: ZonedDays
): TraceVolumePoint[] {
  const out = days.starts.map((start) => ({ time: new Date(start).toISOString(), total: 0, errors: 0, dayZone: days.zone }));
  for (const row of rows) {
    const day = dayIndex(days.starts, row.time.getTime());
    if (day < 0) continue;
    out[day].total += row.total;
    out[day].errors += row.errors;
  }
  return out;
}
