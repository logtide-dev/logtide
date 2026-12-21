// Multi-project conformance for the entry span and service map reads
// (operation stats, latency histogram, duration rank, service health, service
// dependencies, trace services). A list of projects reads the spans of all of
// them as one population: a service or operation of several projects is one
// row with the counts added up and percentiles over all of its spans, and a
// call from a span of one project of the list to a span of another is an edge.
// A list of one project, or with repeats of one, answers like that project
// alone. Every case reads its own projects.

import { describe, expect, it } from 'vitest';
import type { OperationStat, ServiceDependencyResult, SpanRecord, TraceRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';
import { expectBetween, expectMs } from '../harness.js';

const BASE = Date.UTC(2026, 0, 9, 14, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);
const project = (n: number): string => `00000000-0000-4000-8000-0000000f1a${String(n).padStart(2, '0')}`;

const M1 = project(1);
const M2 = project(2);
/** A project with no span at all. */
const EMPTY = project(3);
/** A project of the same shape that no list here names. */
const OUTSIDE = project(4);

function span(projectId: string, spanId: string, extra: Partial<SpanRecord> = {}): SpanRecord {
  const durationMs = extra.durationMs ?? 10;
  const start = extra.startTime ?? at(0);
  return {
    time: start,
    spanId,
    traceId: `mp-${spanId}`,
    projectId,
    serviceName: 'api',
    operationName: 'GET /a',
    startTime: start,
    endTime: new Date(start.getTime() + durationMs),
    durationMs,
    kind: 'SERVER',
    statusCode: 'OK',
    ...extra,
  };
}

const SPANS: SpanRecord[] = [
  // The same service and operation in two projects.
  span(M1, 'a1', { durationMs: 10 }),
  span(M1, 'a2', { durationMs: 20, statusCode: 'ERROR' }),
  span(M2, 'a3', { durationMs: 30 }),
  // A call inside one project.
  span(M1, 'db', { serviceName: 'db', operationName: 'SELECT', kind: 'CLIENT', durationMs: 5, traceId: 'mp-a1', parentSpanId: 'a1' }),
  // A service of one project only.
  span(M2, 'job', { serviceName: 'worker', operationName: 'job', durationMs: 40 }),
  // One trace across the two projects: web (M1) calls pay (M2).
  span(M1, 'web', { serviceName: 'web', operationName: 'checkout', durationMs: 50, traceId: 'mp-x' }),
  span(M2, 'pay', { serviceName: 'pay', operationName: 'charge', durationMs: 25, traceId: 'mp-x', parentSpanId: 'web' }),
  // Never read: no list names its project.
  span(OUTSIDE, 'a9', { durationMs: 9000 }),
  span(OUTSIDE, 'call9', { serviceName: 'secret', operationName: 'leak', traceId: 'mp-x', parentSpanId: 'web' }),
];

function trace(projectId: string, traceId: string, serviceName: string): TraceRecord {
  return { traceId, projectId, serviceName, startTime: at(0), endTime: at(50), durationMs: 50, spanCount: 1, error: false };
}

const TRACES: TraceRecord[] = [
  trace(M1, 'mp-a1', 'api'),
  trace(M1, 'mp-x', 'web'),
  trace(M2, 'mp-a3', 'api'),
  trace(M2, 'mp-job', 'worker'),
  trace(OUTSIDE, 'mp-a9', 'secret'),
];

const names = (rows: OperationStat[]): string[] => rows.map((r) => `${r.service}/${r.operation}`);
const edges = (r: ServiceDependencyResult) =>
  [...r.edges].map(({ source, target, callCount }) => ({ source, target, callCount })).sort((x, y) => (`${x.source} ${x.target}` < `${y.source} ${y.target}` ? -1 : 1));
const nodes = (r: ServiceDependencyResult) => r.nodes.map((n) => [n.name, n.callCount]).sort();
const total = (counts: number[]) => counts.reduce((sum, n) => sum + n, 0);

export function describeMultiProjectConformance(ctx: ConformanceContext): void {
  describe('multi-project reads', () => {
    const window = { from: at(-1000), to: at(1000) };
    let seeded: Promise<void> | null = null;
    const seed = (): Promise<void> =>
      (seeded ??= (async () => {
        const result = await ctx.subject().ingestSpans(SPANS.map((s) => structuredClone(s)));
        expect(result.failed).toBe(0);
        await ctx.subject().upsertTraces(TRACES.map((t) => structuredClone(t)));
      })());

    it('MP01 operation stats over two projects: one row per service and operation, counts added up', async () => {
      await seed();
      const rows = await ctx.subject().getOperationStats({ projectId: [M1, M2], ...window });
      expect(names(rows)).toEqual(['api/GET /a', 'pay/charge', 'web/checkout', 'worker/job']);
      const [api] = rows;
      expect([api.count, api.errorCount]).toEqual([3, 1]);
      expectMs(api.avgMs, 20, 0.01, 'GET /a avgMs');
      expectBetween(api.p50Ms, 10, 30, 'GET /a p50Ms');
      expect(api.p50Ms <= api.p95Ms && api.p95Ms <= api.p99Ms).toBe(true);
    });

    it('MP02 operation stats of one project are the same as a string, a list of one, a repeated id or with an empty project', async () => {
      await seed();
      const s = ctx.subject();
      const one = await s.getOperationStats({ projectId: M1, ...window });
      expect(names(one)).toEqual(['api/GET /a', 'web/checkout']);
      expect([one[0].count, one[0].errorCount]).toEqual([2, 1]);
      expect(await s.getOperationStats({ projectId: [M1], ...window })).toEqual(one);
      expect(await s.getOperationStats({ projectId: [M1, M1], ...window })).toEqual(one);
      expect(await s.getOperationStats({ projectId: [M1, EMPTY], ...window })).toEqual(one);
      expect(names(await s.getOperationStats({ projectId: M2, ...window }))).toEqual(['api/GET /a', 'pay/charge', 'worker/job']);
    });

    it('MP03 operation stats with a service and an exact operation over two projects', async () => {
      await seed();
      const rows = await ctx.subject().getOperationStats({ projectId: [M1, M2], service: 'api', operationExact: 'GET /a', ...window });
      expect(rows.map((r) => [r.service, r.operation, r.count])).toEqual([['api', 'GET /a', 3]]);
    });

    it('MP04 latency histogram over two projects counts the entry spans of both', async () => {
      await seed();
      const s = ctx.subject();
      const both = await s.getLatencyHistogram({ projectId: [M1, M2], ...window, operation: 'GET /a' });
      expect(total(both.counts)).toBe(3);
      const m1 = await s.getLatencyHistogram({ projectId: M1, ...window, operation: 'GET /a' });
      const m2 = await s.getLatencyHistogram({ projectId: M2, ...window, operation: 'GET /a' });
      expect(both.counts).toEqual(m1.counts.map((n, i) => n + m2.counts[i]));
      expect(await s.getLatencyHistogram({ projectId: [M1], ...window, operation: 'GET /a' })).toEqual(m1);
      // Every entry span (SERVER) of the two projects, the CLIENT call left out.
      expect(total((await s.getLatencyHistogram({ projectId: [M1, M2], ...window })).counts)).toBe(6);
    });

    it('MP05 duration rank over two projects', async () => {
      await seed();
      const s = ctx.subject();
      const rank = { serviceName: 'api', operationName: 'GET /a', durationMs: 20, ...window };
      expect(await s.getSpanDurationRank({ projectId: [M1, M2], ...rank })).toEqual({ below: 1, equal: 1, total: 3 });
      const one = await s.getSpanDurationRank({ projectId: M1, ...rank });
      expect(one).toEqual({ below: 1, equal: 1, total: 2 });
      expect(await s.getSpanDurationRank({ projectId: [M1], ...rank })).toEqual(one);
    });

    it('MP06 service health over two projects: one row per service name', async () => {
      await seed();
      const s = ctx.subject();
      const read = async (projectId: string | string[]) =>
        (await s.getServiceHealthStats(projectId, window.from, window.to)).sort((x, y) => (x.serviceName < y.serviceName ? -1 : 1));
      const both = await read([M1, M2]);
      expect(both.map((r) => [r.serviceName, r.totalCalls, r.totalErrors])).toEqual([
        ['api', 3, 1], ['db', 1, 0], ['pay', 1, 0], ['web', 1, 0], ['worker', 1, 0],
      ]);
      expectMs(both[0].avgLatencyMs, 20, 0.01, 'api avgLatencyMs');
      const one = await read(M1);
      expect(one.map((r) => [r.serviceName, r.totalCalls])).toEqual([['api', 2], ['db', 1], ['web', 1]]);
      expect(await read([M1])).toEqual(one);
    });

    it('MP07 service dependencies over two projects draw the calls across them, and only between the projects of the list', async () => {
      await seed();
      const s = ctx.subject();
      const both = await s.getServiceDependencies([M1, M2], window.from, window.to);
      expect(edges(both)).toEqual([
        { source: 'api', target: 'db', callCount: 1 },
        { source: 'web', target: 'pay', callCount: 1 },
      ]);
      expect(nodes(both)).toEqual([['api', 1], ['db', 1], ['pay', 1], ['web', 1]]);
      // One project alone: its own calls, no caller of another project.
      const m1 = await s.getServiceDependencies(M1, window.from, window.to);
      expect(edges(m1)).toEqual([{ source: 'api', target: 'db', callCount: 1 }]);
      expect(await s.getServiceDependencies([M1], window.from, window.to)).toEqual(m1);
      expect(edges(await s.getServiceDependencies(M2, window.from, window.to))).toEqual([]);
      expect(await s.getServiceDependencies([EMPTY, project(5)], window.from, window.to)).toEqual({ nodes: [], edges: [] });
    });

    it('MP08 trace services over two projects, each name once', async () => {
      await seed();
      const s = ctx.subject();
      expect([...(await s.getTraceServices([M1, M2], window.from, window.to))].sort()).toEqual(['api', 'web', 'worker']);
      const one = [...(await s.getTraceServices(M1, window.from, window.to))].sort();
      expect(one).toEqual(['api', 'web']);
      expect([...(await s.getTraceServices([M1], window.from, window.to))].sort()).toEqual(one);
    });

    it('MP09 an empty project list or an empty id is refused', async () => {
      const s = ctx.subject();
      await expect(s.getOperationStats({ projectId: [], ...window })).rejects.toThrow(RangeError);
      await expect(s.getLatencyHistogram({ projectId: [], ...window })).rejects.toThrow(RangeError);
      await expect(s.getServiceDependencies([], window.from, window.to)).rejects.toThrow(RangeError);
      await expect(s.getServiceHealthStats([M1, ''], window.from, window.to)).rejects.toThrow(RangeError);
      await expect(s.getTraceServices([], window.from, window.to)).rejects.toThrow(RangeError);
    });
  });
}
