// Span sample weight conformance: how many spans a stored one stands for
// (1 / sampling probability). The weight is stored on the span and read back,
// 1 for a span stored without one. Operation stats, latency histogram, span
// timeseries, service health and service dependencies weigh their counts,
// errors and averages by it, never their percentiles, and say `estimated` only
// when a span stands for more than itself. Every case reads its own projects.

import { describe, expect, it } from 'vitest';
import { LATENCY_HISTOGRAM_BOUNDS_MS } from '../../core/constants.js';
import type { ServiceDependencyResult, SpanRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';
import { expectMs } from '../harness.js';

const BASE = Date.UTC(2026, 0, 9, 10, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);
const project = (n: number): string => `00000000-0000-4000-8000-0000000f${String(800 + n).padStart(4, '0')}`;

function span(projectId: string, spanId: string, extra: Partial<SpanRecord> = {}): SpanRecord {
  const durationMs = extra.durationMs ?? 10;
  return {
    time: at(0),
    spanId,
    traceId: `sw-${spanId}`,
    projectId,
    serviceName: 'api',
    operationName: 'GET /a',
    startTime: at(0),
    endTime: at(durationMs),
    durationMs,
    kind: 'SERVER',
    statusCode: 'OK',
    ...extra,
  };
}

const A = { attributes: { route: '/a' } };
/** The spans the other readers are checked on, with their weights or, for `plain`, all of weight 1. */
function readerSpans(projectId: string, plain = false): SpanRecord[] {
  const prefix = plain ? 'plain' : 'rd';
  const make = (id: string, sampleWeight: number, extra: Partial<SpanRecord>): SpanRecord =>
    span(projectId, `${prefix}-${id}`, { sampleWeight: plain ? 1 : sampleWeight, ...extra });
  return [
    make('a1', 1, { durationMs: 100, ...A }),
    make('a2', 4, { durationMs: 300, statusCode: 'ERROR', ...A }),
    ...['b1', 'b2', 'b3'].map((id) => make(id, 1, { operationName: 'GET /b', durationMs: 50 })),
    make('parent', 4, { operationName: 'GET /c', durationMs: 500, traceId: `${prefix}-call` }),
    make('child', 4, {
      serviceName: 'db', operationName: 'SELECT', kind: 'CLIENT', durationMs: 200, traceId: `${prefix}-call`, parentSpanId: `${prefix}-parent`,
    }),
  ];
}

const edges = (r: ServiceDependencyResult) => [...r.edges].sort((x, y) => (`${x.source} ${x.target}` < `${y.source} ${y.target}` ? -1 : 1));
const nodes = (r: ServiceDependencyResult) => r.nodes.map((n) => [n.id, n.name, n.callCount]).sort();

export function describeSpanWeightConformance(ctx: ConformanceContext): void {
  describe('span weight', () => {
    const P1 = project(1);
    const P11 = project(11);
    const window = { from: at(-1000), to: at(1000) };
    const ingest = async (spans: SpanRecord[]): Promise<void> => {
      expect((await ctx.subject().ingestSpans(spans)).failed).toBe(0);
    };
    const weights = async (projectId: string): Promise<[string, number | undefined][]> =>
      (await ctx.subject().querySpans({ projectId, ...window })).spans.map((s) => [s.spanId, s.sampleWeight]);

    let seeded: Promise<void> | null = null;
    const seed = (): Promise<void> =>
      (seeded ??= ingest([
        span(P1, 'a'),
        span(P1, 'b', { sampleWeight: 4 }),
        span(P1, 'c', { sampleWeight: 2.5 }),
        span(P1, 'd', { sampleWeight: 1 }),
        span(P11, 'other', { sampleWeight: 9 }),
      ]));

    it('SW01 a span ingested without a weight reads 1', async () => {
      await seed();
      const [a] = await ctx.subject().getSpansByTraceId('sw-a', P1);
      expect(a.sampleWeight).toBe(1);
    });

    it('SW02 whole and fractional weights read back from the span list and the trace', async () => {
      await seed();
      expect(await weights(P1)).toEqual([['a', 1], ['b', 4], ['c', 2.5], ['d', 1]]);
      const [c] = await ctx.subject().getSpansByTraceId('sw-c', P1);
      expect(c.sampleWeight).toBe(2.5);
    });

    it('SW03 a span of another project is not returned', async () => {
      await seed();
      expect(await weights(P11)).toEqual([['other', 9]]);
      expect(await ctx.subject().getSpansByTraceId('sw-other', P1)).toEqual([]);
    });

    it('SW04 spans read and written again keep their weight, as the storage migration does', async () => {
      await seed();
      const copy = project(12);
      const { spans } = await ctx.subject().querySpans({ projectId: P1, ...window });
      await ingest(spans.map((s) => ({ ...s, projectId: copy, spanId: `${s.spanId}-copy`, organizationId: undefined })));
      expect(await weights(copy)).toEqual([['a-copy', 1], ['b-copy', 4], ['c-copy', 2.5], ['d-copy', 1]]);
    });

    it('SW05 a weight that is not a positive finite number rejects the batch', async () => {
      const p = project(13);
      await expect(ctx.subject().ingestSpans([span(p, 'ok'), span(p, 'bad', { sampleWeight: 0 })])).rejects.toThrow(RangeError);
      expect(await weights(p)).toEqual([]);
    });

    const P3 = project(3);
    const P4 = project(4);
    let readersSeeded: Promise<void> | null = null;
    /** P3 carries the weights, P4 the same spans at weight 1. */
    const seedReaders = (): Promise<void> => (readersSeeded ??= ingest([...readerSpans(P3), ...readerSpans(P4, true)]));
    const bucketParams = (projectId: string) => ({
      projectIds: [projectId], ...window, bucketSeconds: 3600,
      attributeFilters: [{ key: 'route', op: 'equals' as const, value: '/a', include_missing: false }],
    });

    it('SW30 operation stats: weighted count, errors, average and order, percentiles of the stored spans', async () => {
      await seedReaders();
      const rows = await ctx.subject().getOperationStats({ projectId: P3, ...window });
      expect(rows.map((r) => [r.operation, r.count, r.errorCount, r.estimated])).toEqual([
        ['GET /a', 5, 4, true],
        ['GET /c', 4, 0, true],
        ['GET /b', 3, 0, undefined],
      ]);
      expect(rows[2]).not.toHaveProperty('estimated');
      expectMs(rows[0].avgMs, 260, 1e-9, 'GET /a avgMs');
      const plain = await ctx.subject().getOperationStats({ projectId: P4, ...window });
      const percentiles = (list: typeof rows) => Object.fromEntries(list.map((r) => [r.operation, [r.p50Ms, r.p95Ms, r.p99Ms]]));
      expect(percentiles(rows)).toEqual(percentiles(plain));
      // MongoDB does not interpolate between so few values.
      if (ctx.engine !== 'mongodb') [rows[0].p50Ms, rows[0].p95Ms, rows[0].p99Ms].forEach((p, i) => expectMs(p, [200, 290, 298][i], 1e-6, `percentile ${i}`));
    });

    it('SW31 latency histogram counts by weight', async () => {
      await seedReaders();
      const h = await ctx.subject().getLatencyHistogram({ projectId: P3, ...window, operation: 'GET /a' });
      const expected = LATENCY_HISTOGRAM_BOUNDS_MS.map((bound) => (bound === 100 ? 1 : bound === 500 ? 4 : 0));
      expect(h).toEqual({ bounds: [...LATENCY_HISTOGRAM_BOUNDS_MS], counts: [...expected, 0], estimated: true });
      const b = await ctx.subject().getLatencyHistogram({ projectId: P3, ...window, operation: 'GET /b' });
      expect(b.counts.reduce((sum, n) => sum + n, 0)).toBe(3);
      expect(b).not.toHaveProperty('estimated');
    });

    it('SW32 span timeseries counts and errors by weight', async () => {
      await seedReaders();
      const [bucket, ...others] = await ctx.subject().getSpanTimeseries(bucketParams(P3));
      expect(others).toEqual([]);
      expect([bucket.time.getTime(), bucket.spanCount, bucket.errorCount, bucket.estimated]).toEqual([BASE, 5, 4, true]);
      const [plain] = await ctx.subject().getSpanTimeseries(bucketParams(P4));
      expect([bucket.p50, bucket.p95, bucket.p99]).toEqual([plain.p50, plain.p95, plain.p99]);
      const byService = await ctx.subject().getSpanTimeseries({ projectIds: [P3], ...window, bucketSeconds: 3600, groupByService: true });
      expect(byService.map((r) => [r.serviceName, r.spanCount, r.errorCount, r.estimated])).toEqual([['api', 12, 4, true], ['db', 4, 0, true]]);
    });

    it('SW33 service health: weighted calls, errors and average', async () => {
      await seedReaders();
      const read = async (projectId: string) =>
        (await ctx.subject().getServiceHealthStats(projectId, window.from, window.to)).sort((x, y) => (x.serviceName < y.serviceName ? -1 : 1));
      const [api, db, ...others] = await read(P3);
      expect(others).toEqual([]);
      expect([api.serviceName, api.totalCalls, api.totalErrors, api.estimated]).toEqual(['api', 12, 4, true]);
      expectMs(api.avgLatencyMs, 287.5, 1e-9, 'api avgLatencyMs');
      expect(db).toEqual({ serviceName: 'db', totalCalls: 4, totalErrors: 0, avgLatencyMs: 200, p95LatencyMs: 200, estimated: true });
      const [plainApi] = await read(P4);
      expect(api.p95LatencyMs).toBe(plainApi.p95LatencyMs);
    });

    it('SW34 a dependency counts the weight of the called span', async () => {
      await seedReaders();
      const r = await ctx.subject().getServiceDependencies(P3, window.from, window.to);
      expect(r.edges).toEqual([{ source: 'api', target: 'db', callCount: 4, estimated: true }]);
      expect(nodes(r)).toEqual([['api', 'api', 4], ['db', 'db', 4]]);
    });

    it('SW35 with every weight 1 nothing is estimated and the numbers count spans', async () => {
      await seedReaders();
      const s = ctx.subject();
      const operations = await s.getOperationStats({ projectId: P4, ...window });
      expect(operations.map((r) => [r.operation, r.count, r.errorCount, r.avgMs])).toEqual([['GET /b', 3, 0, 50], ['GET /a', 2, 1, 200], ['GET /c', 1, 0, 500]]);
      const histogram = await s.getLatencyHistogram({ projectId: P4, ...window });
      expect(histogram.counts.reduce((sum, n) => sum + n, 0)).toBe(6);
      const timeseries = await s.getSpanTimeseries(bucketParams(P4));
      expect(timeseries.map((r) => [r.spanCount, r.errorCount])).toEqual([[2, 1]]);
      const health = await s.getServiceHealthStats(P4, window.from, window.to);
      expect(health.map((r) => [r.serviceName, r.totalCalls, r.totalErrors]).sort()).toEqual([['api', 6, 1], ['db', 1, 0]]);
      const dependencies = await s.getServiceDependencies(P4, window.from, window.to);
      expect(dependencies.edges).toEqual([{ source: 'api', target: 'db', callCount: 1 }]);
      for (const item of [...operations, histogram, ...timeseries, ...health, ...dependencies.edges]) expect(item).not.toHaveProperty('estimated');
    });

    it('SW36 a dependency joins parent and child in one trace of one project, ranges on the child', async () => {
      const p = project(6);
      const other = project(7);
      await ingest([
        // The same span ids in two traces, with different callers.
        span(p, 'dep-root', { serviceName: 'web', traceId: 'dep-1' }),
        span(p, 'dep-call', { serviceName: 'db', traceId: 'dep-1', parentSpanId: 'dep-root', sampleWeight: 2.5 }),
        span(p, 'dep-root', { serviceName: 'job', traceId: 'dep-2', time: at(100), startTime: at(100) }),
        span(p, 'dep-call2', { serviceName: 'db', traceId: 'dep-2', parentSpanId: 'dep-root', time: at(100), startTime: at(100) }),
        // The caller is known to another project only: no edge, and no name of it.
        span(other, 'dep-foreign', { serviceName: 'secret', traceId: 'dep-3' }),
        span(p, 'dep-orphan', { serviceName: 'db', traceId: 'dep-3', parentSpanId: 'dep-foreign' }),
        // A call inside one service is no dependency.
        span(p, 'dep-inner', { serviceName: 'web', traceId: 'dep-1', parentSpanId: 'dep-root' }),
      ]);
      const all = await ctx.subject().getServiceDependencies(p, window.from, window.to);
      expect(edges(all)).toEqual([
        { source: 'job', target: 'db', callCount: 1 },
        { source: 'web', target: 'db', callCount: 2.5, estimated: true },
      ]);
      expect(nodes(all)).toEqual([['db', 'db', 3.5], ['job', 'job', 1], ['web', 'web', 2.5]]);
      const late = await ctx.subject().getServiceDependencies(p, at(50), window.to);
      expect(edges(late)).toEqual([{ source: 'job', target: 'db', callCount: 1 }]);
      expect(await ctx.subject().getServiceDependencies(project(99), window.from, window.to)).toEqual({ nodes: [], edges: [] });
    });

    it('SW37 the caller of a span is found up to an hour before the range, and the range still bounds the calls', async () => {
      const p = project(8);
      const before = (minutes: number) => new Date(window.from.getTime() - minutes * 60_000);
      const inside = new Date(window.from.getTime() + 1);
      await ingest([
        span(p, 'near', { serviceName: 'web', traceId: 'far-1', time: before(30), startTime: before(30) }),
        span(p, 'near-call', { serviceName: 'db', traceId: 'far-1', parentSpanId: 'near', time: inside, startTime: inside }),
        // Called before the range: not counted, though its caller is known.
        span(p, 'near-early', { serviceName: 'cache', traceId: 'far-1', parentSpanId: 'near', time: before(20), startTime: before(20) }),
        span(p, 'far', { serviceName: 'batch', traceId: 'far-2', time: before(180), startTime: before(180) }),
        span(p, 'far-call', { serviceName: 'db', traceId: 'far-2', parentSpanId: 'far', time: inside, startTime: inside }),
      ]);
      expect(edges(await ctx.subject().getServiceDependencies(p, window.from, window.to))).toEqual([{ source: 'web', target: 'db', callCount: 1 }]);
    });
  });
}
