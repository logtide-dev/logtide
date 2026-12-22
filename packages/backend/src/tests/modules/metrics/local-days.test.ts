import { describe, it, expect } from 'vitest';
import type { MetricAggregationFn, MetricTimeBucket } from '@logtide/reservoir';
import { planZonedDays } from '@logtide/shared';
import { metricQueryRequestSchema } from '../../../modules/metrics/query/schema.js';
import { canFoldToDays, readMetricDays } from '../../../modules/metrics/query/local-days.js';

const days = planZonedDays(Date.parse('2026-06-09T12:00:00Z'), Date.parse('2026-06-10T12:00:00Z'), 'Europe/Rome', 3600)!;
const hour = (time: string, value: number, labels?: Record<string, string>): MetricTimeBucket => ({
  bucket: new Date(time),
  value,
  ...(labels ? { labels } : {}),
});

// 21:00Z is still 9 June in Rome, 22:00Z is 10 June.
const hours: Record<string, MetricTimeBucket[]> = {
  count: [hour('2026-06-09T20:00:00Z', 1), hour('2026-06-09T21:00:00Z', 3), hour('2026-06-09T22:00:00Z', 2)],
  avg: [hour('2026-06-09T20:00:00Z', 10), hour('2026-06-09T21:00:00Z', 2), hour('2026-06-09T22:00:00Z', 7)],
};

const fold = async (aggregation: MetricAggregationFn, rows = hours.avg) =>
  (
    await readMetricDays(days, aggregation, async (fn) => ({ timeseries: fn === 'count' && aggregation === 'avg' ? hours.count : rows }))
  ).timeseries.map((b) => [b.bucket.toISOString(), b.value]);

describe('metric days of a zone', () => {
  const ninth = '2026-06-08T22:00:00.000Z';
  const tenth = '2026-06-09T22:00:00.000Z';

  it('weights an average with the point counts', async () => {
    expect(await fold('avg')).toEqual([[ninth, 4], [tenth, 7]]);
  });

  it.each([
    ['sum', 12],
    ['min', 2],
    ['max', 10],
    ['last', 2],
  ] as const)('folds %s', async (aggregation, first) => {
    expect(await fold(aggregation)).toEqual([[ninth, first], [tenth, 7]]);
  });

  it('keeps label sets apart', async () => {
    const rows = [hour('2026-06-09T20:00:00Z', 1, { a: 'x' }), hour('2026-06-09T21:00:00Z', 5, { a: 'y' })];
    expect(await fold('sum', rows)).toEqual([[ninth, 1], [ninth, 5]]);
  });

  it('does not add up percentiles', async () => {
    expect(canFoldToDays('p95')).toBe(false);
    await expect(fold('p95')).rejects.toThrow('cannot be added up');
  });
});

// The app sends whatever zone the browser has: a name this server does not know
// must not fail the request, it gives UTC days.
describe('a viewer zone the server does not know', () => {
  it('is accepted by the metrics query and drawn in UTC days', () => {
    const request = {
      organizationId: '00000000-0000-4000-8000-000000000001',
      from: '2026-06-01T00:00:00Z',
      to: '2026-06-10T00:00:00Z',
      projectIds: null,
      queries: [{ id: 'A', metricName: 'm', aggregation: 'avg' }],
      timezone: 'Mars/Olympus',
    };
    expect(metricQueryRequestSchema.safeParse(request).success).toBe(true);
    expect(planZonedDays(Date.parse(request.from), Date.parse(request.to), request.timezone, 3600)).toBeNull();
  });
});
