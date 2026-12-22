// Metric values of the days of a time zone, added up from hourly buckets. Only
// the aggregations that hours determine exactly: percentiles do not.

import type { MetricAggregationFn, MetricTimeBucket } from '@logtide/reservoir';
import { dayIndex, type ZonedDays } from '@logtide/shared';
import { labelKey } from './series-fold.js';

const FOLDABLE: ReadonlySet<string> = new Set(['sum', 'count', 'min', 'max', 'last', 'avg', 'rate']);

export function canFoldToDays(aggregation: string): boolean {
  return FOLDABLE.has(aggregation);
}


/**
 * The daily buckets of `aggregation`, stamped with the day start, from hourly
 * reads. An average is weighted with the hourly point counts.
 */
export async function readMetricDays<R extends { timeseries: MetricTimeBucket[] }>(
  days: ZonedDays,
  aggregation: MetricAggregationFn,
  readHours: (aggregation: MetricAggregationFn) => Promise<R>
): Promise<R> {
  if (!canFoldToDays(aggregation)) {
    throw new Error(`Aggregation ${aggregation} cannot be added up into days`);
  }
  const [result, counted] = await Promise.all([
    readHours(aggregation),
    aggregation === 'avg' ? readHours('count') : null,
  ]);
  const slot = (b: MetricTimeBucket) => `${new Date(b.bucket).getTime()}|${labelKey(b.labels ?? {})}`;
  const weights = new Map((counted?.timeseries ?? []).map((b) => [slot(b), b.value]));

  const acc = new Map<string, { bucket: MetricTimeBucket; weight: number; at: number }>();
  for (const hour of result?.timeseries ?? []) {
    const at = new Date(hour.bucket).getTime();
    const day = dayIndex(days.starts, at);
    if (day < 0 || at >= days.end) continue;
    const weight = aggregation === 'avg' ? (weights.get(slot(hour)) ?? 0) : 1;
    if (weight === 0) continue;
    const value = aggregation === 'avg' ? hour.value * weight : hour.value;
    const key = `${day}|${labelKey(hour.labels ?? {})}`;
    const seen = acc.get(key);
    if (!seen) {
      acc.set(key, { bucket: { ...hour, bucket: new Date(days.starts[day]), value }, weight, at });
      continue;
    }
    seen.weight += weight;
    switch (aggregation) {
      case 'min':
        seen.bucket.value = Math.min(seen.bucket.value, value);
        break;
      case 'max':
        seen.bucket.value = Math.max(seen.bucket.value, value);
        break;
      case 'last':
        if (at > seen.at) seen.bucket.value = value;
        break;
      default:
        seen.bucket.value += value;
    }
    seen.at = Math.max(seen.at, at);
  }

  const timeseries = [...acc.values()].map(({ bucket, weight }) =>
    aggregation === 'avg' ? { ...bucket, value: bucket.value / weight } : bucket
  );
  timeseries.sort((a, b) => a.bucket.getTime() - b.bucket.getTime());
  return { ...result, timeseries };
}
