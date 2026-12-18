// Hourly span totals conformance: span analytics over more than
// SPAN_TOTALS_MIN_RANGE_MS may come from totals kept per hour. Whatever an
// engine keeps, every answer must be the one of the spans: counts, errors, sums
// and averages exactly, percentiles within the width of a duration quantum.
// The expected values come from the reference engine over the same spans;
// MongoDB, whose percentiles are approximate, may be off by a few ranks. The
// cases run in order on one project: before the totals exist, once they are
// built, after late spans, and after deletes.

import { expect, describe, it } from 'vitest';
import { SPAN_TOTALS_MIN_RANGE_MS } from '../../core/duration-quantum.js';
import type { SpanAggregateParams, SpanAggregateResult, SpanKind, SpanRecord, SpanStatusCode } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';
import { ReferenceEngine } from '../reference-engine.js';

const HOUR = 3_600_000;
const BASE = Date.UTC(2026, 1, 3, 0, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);
const project = (n: number): string => `00000000-0000-4000-8000-0000000f${String(900 + n).padStart(4, '0')}`;
const MAIN = project(1);
const OTHER = project(2);
/** Root spans only: no entry kind anywhere. */
const ROOTS = project(3);

/** Half a quantum, with a little room for the interpolation between two of them. */
const TOLERANCE = 1 / 60;

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

const SERVICES = ['api', 'worker', 'Web', 'billing'];
const KINDS: (SpanKind | undefined)[] = ['SERVER', 'CLIENT', 'INTERNAL', 'CONSUMER', undefined];
const STATUSES: (SpanStatusCode | undefined)[] = ['OK', 'OK', 'ERROR', 'UNSET', undefined];

/** Spans over 30 hours, with some on the exact borders of an hour and durations around every bound. */
function seedSpans(projectId: string, count: number, seed: number, rootsOnly = false): SpanRecord[] {
  const next = random(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)];
  return Array.from({ length: count }, (_, i) => {
    const hour = Math.floor(next() * 30);
    const offset = i % 10 === 0 ? 0 : i % 10 === 1 ? HOUR - 1 : Math.floor(next() * HOUR);
    const durationMs = i % 7 === 0 ? pick([0, 1, 5, 10, 63, 64, 100, 250, 1000, 5000, 60_000, 60_001]) : Math.floor(Math.exp(next() * 12));
    const time = at(hour * HOUR + offset);
    return {
      time,
      startTime: time,
      endTime: new Date(time.getTime() + durationMs),
      durationMs,
      spanId: `st-${projectId.slice(-3)}-${seed}-${i}`,
      traceId: `st-${projectId.slice(-3)}-${seed}-t${Math.floor(i / 3)}`,
      parentSpanId: rootsOnly || i % 3 === 0 ? undefined : `st-${projectId.slice(-3)}-${seed}-${i - (i % 3)}`,
      projectId,
      serviceName: pick(SERVICES),
      operationName: `op ${Math.floor(next() * 5)}`,
      kind: rootsOnly ? pick(['INTERNAL', undefined] as const) : pick(KINDS),
      statusCode: pick(STATUSES),
      ...(i % 5 === 0 ? { sampleWeight: pick([1, 2, 2.5, 10]) } : {}),
      attributes: { region: pick(['eu', 'us']) },
    };
  });
}

const near = (actual: number, expected: number, what: string): void => {
  expect(Math.abs(actual - expected), `${what}: ${actual} instead of ${expected}`).toBeLessThanOrEqual(Math.max(1e-6, Math.abs(expected) * 1e-9));
};
/** A percentile between those of the two ends (equal to the exact one, unless the engine approximates them), within a quantum. */
const percentile = (actual: number | null, low: number | null, high: number | null, what: string): void => {
  if (actual === null || low === null || high === null) return void expect(actual, what).toBe(low);
  expect(actual, `${what}: ${actual} instead of ${low} to ${high}`).toBeGreaterThanOrEqual(low * (1 - TOLERANCE) - 1e-6);
  expect(actual, `${what}: ${actual} instead of ${low} to ${high}`).toBeLessThanOrEqual(high * (1 + TOLERANCE) + 1e-6);
};
/** The exact answer, and those of the two ends between which its percentiles may lie. */
type Expected<T> = { exact: T; low: T; high: T };

const key = (values: unknown): string => JSON.stringify(values);

/** Counts exactly, percentiles within the tolerance; the order of the groups only when `ordered`. */
function sameAggregate(actual: SpanAggregateResult, { exact: expected, low, high }: Expected<SpanAggregateResult>, what: string, ordered: boolean): void {
  const keys = (r: SpanAggregateResult) => r.groups.map((g) => key(g.values));
  expect(actual.totalGroups, `${what} totalGroups`).toBe(expected.totalGroups);
  expect(actual.estimated, `${what} estimated`).toBe(expected.estimated);
  if (ordered) expect(keys(actual), what).toEqual(keys(expected));
  else expect(keys(actual).sort(), what).toEqual(keys(expected).sort());
  const groupOf = (r: SpanAggregateResult, values: unknown) => r.groups.find((g) => key(g.values) === key(values))!;
  const byKey = new Map(actual.groups.map((g) => [key(g.values), g]));
  for (const want of expected.groups) {
    const got = byKey.get(key(want.values))!;
    const [bottom, top] = [groupOf(low, want.values), groupOf(high, want.values)];
    const name = `${what} ${key(want.values)}`;
    expect([got.stored, got.estimated], name).toEqual([want.stored, want.estimated]);
    for (const field of ['count', 'errorCount', 'sumMs', 'avgMs'] as const) near(got[field], want[field], `${name} ${field}`);
    for (const field of ['p50Ms', 'p95Ms', 'p99Ms'] as const) percentile(got[field], bottom[field], top[field], `${name} ${field}`);
    expect(got.series?.map((s) => [s.time.getTime(), s.stored]), `${name} series`).toEqual(want.series?.map((s) => [s.time.getTime(), s.stored]));
    want.series?.forEach((point, i) => {
      const other = got.series![i];
      for (const field of ['count', 'errorCount', 'avgMs'] as const) near(other[field], point[field], `${name} series ${i} ${field}`);
      for (const field of ['p50Ms', 'p95Ms', 'p99Ms'] as const) percentile(other[field], bottom.series![i][field], top.series![i][field], `${name} series ${i} ${field}`);
    });
  }
}

/** Whole hours, hours cut in the middle, one millisecond around the border, and a range as long as the threshold. */
const RANGES: [string, Date, Date][] = [
  ['everything', at(-HOUR), at(31 * HOUR)],
  ['whole hours', at(2 * HOUR), at(20 * HOUR - 1)],
  ['cut hours', at(2 * HOUR + 1_234_567), at(19 * HOUR + 2_345_678)],
  ['borders included', at(3 * HOUR), at(12 * HOUR)],
  ['just inside the borders', at(3 * HOUR + 1), at(12 * HOUR - 1)],
  ['at the threshold', at(5 * HOUR), at(5 * HOUR + SPAN_TOTALS_MIN_RANGE_MS)],
  ['just over the threshold', at(5 * HOUR + 10), at(5 * HOUR + SPAN_TOTALS_MIN_RANGE_MS + 11)],
];

type AggregateCase = [string, Omit<SpanAggregateParams, 'projectId' | 'from' | 'to'>, ordered?: boolean];
const AGGREGATES: AggregateCase[] = [
  ['total', {}],
  ['by service', { groupBy: [{ field: 'service' }] }],
  ['by operation and status', { groupBy: [{ field: 'operation' }, { field: 'status' }], limit: 50 }],
  ['by kind and service, few', { groupBy: [{ field: 'kind' }, { field: 'service' }], limit: 3 }],
  ['by status ascending sum', { groupBy: [{ field: 'status' }], orderBy: 'sumMs', orderDirection: 'asc' }],
  ['by error rate', { groupBy: [{ field: 'operation' }], orderBy: 'errorRate' }],
  ['by p95', { groupBy: [{ field: 'kind' }], orderBy: 'p95Ms', limit: 50 }, false],
  ['at least 12 stored', { groupBy: [{ field: 'service' }, { field: 'operation' }], minStored: 12, limit: 50 }],
  ['named groups', { groupBy: [{ field: 'service' }, { field: 'kind' }], onlyGroups: [['api', null], ['Web', 'SERVER'], ['none', 'CLIENT']] }],
  // A null value alone: no other group to hide a read that finds nothing for it.
  ['the group without a kind', { groupBy: [{ field: 'kind' }], onlyGroups: [[null]], bucketSeconds: 3600 }],
  ['without a kind, by service', { groupBy: [{ field: 'service' }, { field: 'kind' }], onlyGroups: [['worker', null]], bucketSeconds: 7200 }],
  ['unset status alone', { statusCode: 'UNSET', groupBy: [{ field: 'service' }] }],
  ['hourly series', { groupBy: [{ field: 'service' }], bucketSeconds: 3600 }],
  ['series of 3 hours', { bucketSeconds: 3 * 3600 }],
  // Not a whole number of hours: not for the totals.
  ['series of 30 minutes', { bucketSeconds: 1800 }],
  ['one service, errors', { serviceName: 'api', statusCode: 'ERROR', groupBy: [{ field: 'operation' }] }],
  ['unset status', { statusCode: 'UNSET', groupBy: [{ field: 'status' }, { field: 'kind' }], limit: 50 }],
  ['entry kinds of two services', { kind: ['SERVER', 'CONSUMER'], serviceName: ['worker', 'Web'] }],
  ['one operation', { operationName: 'op 3', groupBy: [{ field: 'service' }] }],
  // Only the spans know these.
  ['slow spans', { minDurationMs: 200, maxDurationMs: 5000, groupBy: [{ field: 'service' }] }],
  ['by attribute', { groupBy: [{ attribute: 'region' }] }],
  ['with an attribute', { attributeFilters: [{ key: 'region', op: 'equals', value: 'eu', include_missing: false }], groupBy: [{ field: 'service' }] }],
];

/** Every read that may use the totals, against the reference, over every range. */
async function compareAll(ctx: ConformanceContext, reference: ReferenceEngine, state: string): Promise<void> {
  const subject = ctx.subject();
  const exact = ctx.engine !== 'mongodb';
  const [below, above] = exact ? [reference, reference] : [reference.shifted(-1), reference.shifted(1)];
  const expected = async <T>(read: (engine: ReferenceEngine) => Promise<T>): Promise<Expected<T>> =>
    ({ exact: await read(reference), low: await read(below), high: await read(above) });
  for (const [rangeName, from, to] of RANGES) {
    const what = `${state}, ${rangeName}`;
    for (const [name, params, ordered = true] of AGGREGATES) {
      for (const projectId of params.groupBy ? [MAIN] : [MAIN, OTHER, [MAIN, OTHER]]) {
        const p: SpanAggregateParams = { projectId, from, to, ...params };
        sameAggregate(await subject.aggregateSpans(p), await expected((e) => e.aggregateSpans(p.orderBy === 'p95Ms' ? { ...p, orderBy: 'count' } : p)), `${what}, ${name}`, ordered);
      }
    }
    for (const extra of [{}, { serviceName: 'api' }, { statusCode: 'ERROR' as const }]) {
      const p = { projectId: MAIN, from, to, bucketSeconds: 3600, ...extra };
      const [got, want] = [await subject.getSpanHeatmap(p), await reference.getSpanHeatmap(p)];
      expect(got.estimated, `${what}, heatmap`).toBe(want.estimated);
      expect(got.cells.map((c) => [c.time.getTime(), c.bucket]), `${what}, heatmap`).toEqual(want.cells.map((c) => [c.time.getTime(), c.bucket]));
      want.cells.forEach((cell, i) => {
        near(got.cells[i].count, cell.count, `${what}, heatmap ${i}`);
        near(got.cells[i].errorCount, cell.errorCount, `${what}, heatmap errors ${i}`);
      });
    }
    for (const p of [
      { projectId: MAIN }, { projectId: MAIN, service: 'worker' }, { projectId: MAIN, kinds: 'all' as const }, { projectId: MAIN, kinds: ['CLIENT' as const] },
      { projectId: MAIN, operationExact: 'op 2' }, { projectId: MAIN, operationExact: 'no such' }, { projectId: ROOTS }, { projectId: ROOTS, operationExact: 'op 1' },
    ]) {
      const got = await subject.getOperationStats({ ...p, from, to });
      const { exact: want, low, high } = await expected((e) => e.getOperationStats({ ...p, from, to }));
      const name = `${what}, operations ${key(p)}`;
      expect(got.map((o) => [o.service, o.operation, o.estimated]), name).toEqual(want.map((o) => [o.service, o.operation, o.estimated]));
      want.forEach((o, i) => {
        for (const field of ['count', 'errorCount', 'avgMs'] as const) near(got[i][field], o[field], `${name} ${i} ${field}`);
        for (const field of ['p50Ms', 'p95Ms', 'p99Ms'] as const) percentile(got[i][field], low[i][field], high[i][field], `${name} ${i} ${field}`);
      });
    }
    for (const p of [{ projectId: MAIN }, { projectId: MAIN, service: 'api', operation: 'op 1' }, { projectId: MAIN, operation: 'no such' }, { projectId: ROOTS }]) {
      const [got, want] = [await subject.getLatencyHistogram({ ...p, from, to }), await reference.getLatencyHistogram({ ...p, from, to })];
      expect(got.estimated, `${what}, histogram ${key(p)}`).toBe(want.estimated);
      want.counts.forEach((n, i) => near(got.counts[i], n, `${what}, histogram ${key(p)} ${i}`));
    }
    for (const p of [
      { bucket: 'hour' as const }, { bucket: 'day' as const, groupByService: true }, { bucketSeconds: 7200, kinds: ['SERVER' as const] },
      { bucketSeconds: 900 }, { bucket: 'hour' as const, serviceName: ['api', 'Web'], groupByService: true },
    ]) {
      const params = { projectIds: [MAIN], from, to, ...p };
      const got = await subject.getSpanTimeseries(params);
      const { exact: want, low, high } = await expected((e) => e.getSpanTimeseries(params));
      const name = `${what}, timeseries ${key(p)}`;
      expect(got.map((b) => [b.time.getTime(), b.serviceName, b.estimated]), name).toEqual(want.map((b) => [b.time.getTime(), b.serviceName, b.estimated]));
      want.forEach((b, i) => {
        for (const field of ['spanCount', 'errorCount'] as const) near(got[i][field], b[field], `${name} ${i} ${field}`);
        for (const field of ['p50', 'p95', 'p99'] as const) percentile(got[i][field], low[i][field], high[i][field], `${name} ${i} ${field}`);
      });
    }
    const sorted = <T extends { serviceName: string }>(rows: T[]) => [...rows].sort((a, b) => (a.serviceName < b.serviceName ? -1 : 1));
    const got = sorted(await subject.getServiceHealthStats(MAIN, from, to));
    const { exact: want, low, high } = await expected(async (e) => sorted(await e.getServiceHealthStats(MAIN, from, to)));
    expect(got.map((s) => [s.serviceName, s.estimated]), `${what}, health`).toEqual(want.map((s) => [s.serviceName, s.estimated]));
    want.forEach((s, i) => {
      for (const field of ['totalCalls', 'totalErrors', 'avgLatencyMs'] as const) near(got[i][field], s[field], `${what}, health ${s.serviceName} ${field}`);
      percentile(got[i].p95LatencyMs, low[i].p95LatencyMs, high[i].p95LatencyMs, `${what}, health ${s.serviceName} p95`);
    });
  }
}

export function describeSpanTotalsConformance(ctx: ConformanceContext): void {
  describe('span totals', () => {
    const reference = new ReferenceEngine();
    const ingest = async (spans: SpanRecord[]): Promise<void> => {
      expect((await ctx.subject().ingestSpans(spans)).failed).toBe(0);
      await reference.ingestSpans(spans);
    };
    const refresh = async (): Promise<void> => {
      for (let i = 0; i < 2_000; i++) if (await ctx.subject().refreshSpanTotals()) return;
      throw new Error('The span totals are never finished');
    };
    /** ClickHouse deletes in the background: waits until the spans themselves are gone. */
    const settled = async (): Promise<void> => {
      const p = { projectId: [MAIN, OTHER], from: at(-HOUR), to: at(31 * HOUR), limit: 1 };
      await expect.poll(async () => (await ctx.subject().querySpans(p)).total, { timeout: 60_000 }).toBe((await reference.querySpans(p)).total);
    };
    const usesTotals = async (from: Date, to: Date): Promise<boolean> =>
      (await ctx.subject().aggregateSpans({ projectId: MAIN, from, to })).percentiles === 'approximate';

    it('ST01 long ranges are right before any total is built', async () => {
      await ingest([...seedSpans(MAIN, 900, 1), ...seedSpans(OTHER, 200, 2), ...seedSpans(ROOTS, 200, 3, true)]);
      await compareAll(ctx, reference, 'not built');
    }, 120_000);

    it('ST02 the same answers come from the totals', async () => {
      await refresh();
      await compareAll(ctx, reference, 'built');
      if (ctx.engine !== 'reference') expect(await usesTotals(at(0), at(29 * HOUR))).toBe(true);
    }, 180_000);

    it('ST03 late spans are counted after the next refresh, in hours already built and in empty ones', async () => {
      await ingest([...seedSpans(MAIN, 120, 4), ...seedSpans(MAIN, 3, 5).map((s) => ({ ...s, spanId: `${s.spanId}-new`, serviceName: 'late only' }))]);
      await refresh();
      await compareAll(ctx, reference, 'late');
    }, 180_000);

    it('ST04 deleted spans are gone at once, and a refresh does not bring them back', async () => {
      // Through the middle of an hour, as a retention cutoff does.
      const cutoff = at(7 * HOUR + 1_000_000);
      await ctx.subject().deleteSpansByTimeRange({ projectId: MAIN, from: new Date(0), to: cutoff });
      await ctx.subject().deleteSpansByTimeRange({ projectId: MAIN, serviceName: 'worker', from: at(10 * HOUR), to: at(14 * HOUR + 5) });
      await reference.deleteSpansByTimeRange({ projectId: MAIN, from: new Date(0), to: cutoff });
      await reference.deleteSpansByTimeRange({ projectId: MAIN, serviceName: 'worker', from: at(10 * HOUR), to: at(14 * HOUR + 5) });
      // While the spans may still be there: totals built now must not keep them.
      await ctx.subject().refreshSpanTotals();
      await settled();
      await compareAll(ctx, reference, 'deleted');
      await refresh();
      await compareAll(ctx, reference, 'deleted and refreshed');
    }, 300_000);

    it('ST05 a project deleted as a whole has no totals, its neighbour keeps them', async () => {
      const all = { from: new Date(0), to: new Date('2100-01-01T00:00:00Z') };
      await ctx.subject().deleteSpansByTimeRange({ projectId: OTHER, ...all });
      await reference.deleteSpansByTimeRange({ projectId: OTHER, ...all });
      await ctx.subject().refreshSpanTotals();
      await settled();
      for (let i = 0; i < 2; i++) {
        expect((await ctx.subject().aggregateSpans({ projectId: OTHER, from: at(0), to: at(30 * HOUR) })).groups).toEqual([]);
        expect(await ctx.subject().getServiceHealthStats(OTHER, at(0), at(30 * HOUR))).toEqual([]);
        await refresh();
      }
      await compareAll(ctx, reference, 'neighbour purged');
    }, 180_000);
  });
}
