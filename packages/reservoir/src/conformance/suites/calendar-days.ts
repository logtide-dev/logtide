// Calendar-day conformance (1.10). Daily charts in a viewer's time zone are
// hourly (or quarter-hour) UTC buckets added up into the days of that zone, so
// the engines agree on a day as long as they agree on the buckets. These cases
// pin that down around a 23 hour day in Europe/Rome and around midnight in
// Asia/Kolkata, for every source the charts read: log histogram, span
// timeseries, trace volume and metric aggregation.
// Projects are this suite's own; the seed is written once, by the first case.

import { dayIndex, planZonedDays, type ZonedDays } from '@logtide/shared';
import { describe, expect, it } from 'vitest';
import type { LogRecord, MetricAggregationFn, MetricRecord, SpanRecord, TraceRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';

const PROJECT = '00000000-0000-4000-8000-0000000fca01';
const ORG = '00000000-0000-4000-8000-0000000fca11';

// Rome days: 28 March from 27T23:00Z, 29 March (23 hours) from 28T23:00Z, 30
// March from 29T22:00Z. Kolkata days start at 18:30Z.
const AT = [
  '2026-03-28T18:29:59.999Z',
  '2026-03-28T18:30:00.000Z',
  '2026-03-28T22:59:59.999Z',
  '2026-03-28T23:00:00.000Z',
  '2026-03-29T21:59:59.999Z',
  '2026-03-29T22:00:00.000Z',
].map((iso) => new Date(iso));

const FROM = new Date('2026-03-28T00:00:00.000Z');
const TO = new Date('2026-03-30T12:00:00.000Z');
const PER_ROME_DAY = [3, 2, 1];
const PER_KOLKATA_DAY = [1, 3, 2];

const plan = (zone: string): ZonedDays => planZonedDays(FROM.getTime(), TO.getTime(), zone, 900)!;

function perDay<T>(days: ZonedDays, rows: T[], time: (row: T) => Date, value: (row: T) => number): number[] {
  const out = days.starts.map(() => 0);
  for (const row of rows) {
    const day = dayIndex(days.starts, time(row).getTime());
    if (day >= 0) out[day] += value(row);
  }
  return out;
}

const logs: LogRecord[] = AT.map((time, i) => ({
  time,
  projectId: PROJECT,
  organizationId: ORG,
  service: 'cal',
  level: 'info',
  message: `calendar ${i}`,
}));

const spans: SpanRecord[] = AT.map((time, i) => ({
  time,
  spanId: `cal-span-${i}`,
  traceId: `cal-trace-${i}`,
  projectId: PROJECT,
  organizationId: ORG,
  serviceName: 'cal',
  operationName: 'GET /cal',
  startTime: time,
  endTime: new Date(time.getTime() + 100),
  durationMs: 100,
  kind: 'SERVER',
  statusCode: 'OK',
}));

const traces: TraceRecord[] = AT.map((time, i) => ({
  traceId: `cal-trace-${i}`,
  organizationId: ORG,
  projectId: PROJECT,
  serviceName: 'cal',
  rootServiceName: 'cal',
  rootOperationName: 'GET /cal',
  startTime: time,
  endTime: new Date(time.getTime() + 100),
  durationMs: 100,
  spanCount: 1,
  error: false,
}));

const metrics: MetricRecord[] = AT.map((time, i) => ({
  time,
  organizationId: ORG,
  projectId: PROJECT,
  metricName: 'cal.value',
  metricType: 'gauge',
  value: i + 1,
  serviceName: 'cal',
}));

// A second service in the same hours: a rollup keeps a row per service, and an
// average has to weigh them by their points (three of 100 against one).
const otherMetrics: MetricRecord[] = [AT[0], AT[3], AT[3], AT[3]].map((time, i) => ({
  time: new Date(time.getTime() + i),
  organizationId: ORG,
  projectId: PROJECT,
  metricName: 'cal.value',
  metricType: 'gauge',
  value: 100,
  serviceName: 'cal-b',
}));

export function describeCalendarDaysConformance(ctx: ConformanceContext): void {
  describe('calendar days', () => {
    let seeded: Promise<void> | null = null;
    const subject = async () => {
      seeded ??= (async () => {
        const results = [
          await ctx.subject().ingest(structuredClone(logs)),
          await ctx.subject().ingestSpans(structuredClone(spans)),
          await ctx.subject().ingestMetrics(structuredClone([...metrics, ...otherMetrics])),
        ];
        const failed = results.find((r) => r.failed > 0);
        if (failed) throw new Error(`Seeding calendar days failed: ${JSON.stringify(failed)}`);
        await ctx.subject().upsertTraces(structuredClone(traces));
      })();
      await seeded;
      return ctx.subject();
    };

    it.each([
      ['Europe/Rome', 3600, PER_ROME_DAY],
      ['Europe/Rome', 900, PER_ROME_DAY],
      ['Asia/Kolkata', 900, PER_KOLKATA_DAY],
    ] as const)('D01 log histogram of %s days from %i second buckets', async (zone, bucketSeconds, expected) => {
      const reservoir = await subject();
      const result = await reservoir.histogram({ projectId: PROJECT, from: FROM, to: TO, bucketSeconds });
      expect(perDay(plan(zone), result.buckets, (b) => b.time, (b) => b.total)).toEqual(expected);
    });

    it('D02 hourly span timeseries and trace volume', async () => {
      const reservoir = await subject();
      const days = plan('Europe/Rome');
      const series = await reservoir.getSpanTimeseries({ projectIds: [PROJECT], from: FROM, to: TO, bucket: 'hour' });
      expect(perDay(days, series, (r) => r.time, (r) => r.spanCount)).toEqual(PER_ROME_DAY);
      const volume = await reservoir.getTraceVolume({ projectId: PROJECT, from: FROM, to: TO, bucketSeconds: 3600 });
      expect(perDay(days, volume, (r) => r.time, (r) => r.total)).toEqual(PER_ROME_DAY);
    });

    it('D03 hourly metric count, sum and average across two services', async () => {
      const reservoir = await subject();
      const days = plan('Europe/Rome');
      const hourly = async (aggregation: MetricAggregationFn) =>
        (
          await reservoir.aggregateMetrics({
            projectId: PROJECT,
            metricName: 'cal.value',
            from: FROM,
            to: TO,
            interval: '1h',
            aggregation,
            // This schema has no TimescaleDB rollups: a filter every point
            // passes reads the raw points there, the others use their own.
            ...(ctx.engine === 'timescale' ? { filters: [{ scope: 'metric', key: 'absent', op: 'notExists', values: [] }] } : {}),
          })
        ).timeseries;
      const fold = (rows: Awaited<ReturnType<typeof hourly>>) =>
        perDay(days, rows, (b) => new Date(b.bucket), (b) => b.value);

      const [counts, sums, averages] = [await hourly('count'), await hourly('sum'), await hourly('avg')];
      expect(fold(counts)).toEqual([4, 5, 1]);
      expect(fold(sums)).toEqual([106, 309, 6]);
      // Each hour's average weighed with its count gives the day's average.
      const weights = new Map(counts.map((b) => [new Date(b.bucket).getTime(), b.value]));
      const weighed = averages.map((b) => ({ ...b, value: b.value * (weights.get(new Date(b.bucket).getTime()) ?? 0) }));
      fold(weighed).forEach((sum, day) => expect(sum / [4, 5, 1][day]).toBeCloseTo([26.5, 61.8, 6][day], 6));
    });
  });
}
