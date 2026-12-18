// aggregateSpans conformance (span analytics 1.9): groups over zero, one or
// two dimensions (built-in fields or attributes by their scalar text, `null`
// for a span without a value), ordered by a measure descending, ties by the
// group values in byte order with `null` last; `totalGroups` capped at
// 10,000; filters and the inclusive `time` range as in querySpans; project
// isolation. Every case reads its own projects.

import { describe, expect, it } from 'vitest';
import type { SpanAggregateParams, SpanAggregateResult, SpanAggregateSeriesPoint, SpanRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';
import { expectMs } from '../harness.js';

const T = (hh: number, mm: number, ss = 0): number => Date.UTC(2026, 0, 9, hh, mm, ss);
const project = (n: number): string => `00000000-0000-4000-8000-0000000f${String(400 + n).padStart(4, '0')}`;

const P1 = project(1);
const P2 = project(2);
const P3 = project(3);
const P4 = project(4);
const P5 = project(5);

/** The P1 window: every seeded P1 span lies in it. */
const DAY_RANGE = { from: new Date(T(10, 0)), to: new Date(T(12, 0)) };
const NOT_BULK = ['api', 'worker', 'web'];

function span(projectId: string, spanId: string, at: number, extra: Partial<SpanRecord>): SpanRecord {
  const durationMs = extra.durationMs ?? 10;
  return {
    time: new Date(at),
    spanId,
    traceId: `sa-${spanId}`,
    projectId,
    serviceName: 'api',
    operationName: 'op',
    startTime: new Date(at),
    endTime: new Date(at + durationMs),
    durationMs,
    ...extra,
  };
}

const PROD = { 'deployment.environment': 'prod' };
const STAGING = { 'deployment.environment': 'staging' };

const P1_SPANS: SpanRecord[] = [
  span(P1, 'a1', T(10, 10), {
    serviceName: 'api', operationName: 'GET /users', kind: 'SERVER', statusCode: 'OK', durationMs: 100,
    attributes: { 'http.status_code': 200, 'cache.hit': true }, resourceAttributes: PROD,
  }),
  span(P1, 'a2', T(10, 50), {
    serviceName: 'api', operationName: 'GET /users', kind: 'SERVER', statusCode: 'ERROR', durationMs: 300,
    attributes: { 'http.status_code': '200', 'cache.hit': 'true' }, resourceAttributes: PROD,
  }),
  span(P1, 'a3', T(11, 5), {
    serviceName: 'api', operationName: 'GET /users', kind: 'SERVER', statusCode: 'ERROR', durationMs: 500,
    attributes: { 'http.status_code': 500 }, resourceAttributes: PROD,
  }),
  span(P1, 'a4', T(11, 10), {
    serviceName: 'api', operationName: 'POST /orders', kind: 'SERVER', statusCode: 'OK', durationMs: 50, resourceAttributes: PROD,
  }),
  span(P1, 'a5', T(11, 20), {
    serviceName: 'worker', operationName: 'job run', kind: 'CONSUMER', statusCode: 'ERROR', durationMs: 2000,
    attributes: { 'queue.name': 'a_b' }, resourceAttributes: STAGING,
  }),
  span(P1, 'a6', T(10, 30), {
    serviceName: 'worker', operationName: 'job run', kind: 'CONSUMER', statusCode: 'OK', durationMs: 20,
    attributes: { 'queue.name': 'axb' }, resourceAttributes: STAGING,
  }),
  span(P1, 'a7', T(10, 40), { serviceName: 'web', operationName: 'GET /users', kind: 'CLIENT', statusCode: 'UNSET', durationMs: 10 }),
  span(P1, 'a8', T(11, 50), {
    serviceName: 'web', operationName: 'GET /users', kind: 'CLIENT', statusCode: 'OK', durationMs: 10,
    attributes: { http: { status_code: 404 } },
  }),
  // Percentile seed: durations 1 to 100 ms, one per second from 10:00:00.
  ...Array.from({ length: 100 }, (_, i) =>
    span(P1, `bulk-${i + 1}`, T(10, 0, i), { serviceName: 'bulk', operationName: 'bulk op', kind: 'INTERNAL', statusCode: 'OK', durationMs: i + 1 })),
];

const P2_SPANS: SpanRecord[] = [
  span(P2, 'b1', T(10, 15), { serviceName: 'api', operationName: 'GET /users', kind: 'SERVER', statusCode: 'OK', durationMs: 40 }),
];

/** 10,050 spans, one per minute, each with its own `req.id` (Review Focus 3). */
const P3_START = Date.UTC(2026, 0, 2, 0, 0, 0);
const P3_COUNT = 10_050;
const reqId = (i: number): string => `r${String(i).padStart(5, '0')}`;
const P3_SPANS: SpanRecord[] = Array.from({ length: P3_COUNT }, (_, i) =>
  span(P3, `h${i + 1}`, P3_START + i * 60_000, { serviceName: 'api', kind: 'SERVER', statusCode: 'OK', durationMs: 5, attributes: { 'req.id': reqId(i + 1) } }));
const P3_RANGE = { from: new Date(P3_START), to: new Date(P3_START + (P3_COUNT - 1) * 60_000) };

const P4_SPANS: SpanRecord[] = [
  span(P4, 'k1', T(10, 1), { attributes: { 'a.b': 'literal', '$x': 'dollar' } }),
  span(P4, 'k2', T(10, 2), { attributes: { a: { b: 'nested' }, x: 'plain' } }),
  span(P4, 'k3', T(10, 3), { attributes: { a: 'flat', b: 'other', $y: 'other' } }),
];

/** Two of the UNSET spans are stored without a status. */
const P5_SPANS: SpanRecord[] = [
  span(P5, 'u1', T(10, 1), { statusCode: 'UNSET', durationMs: 10 }),
  span(P5, 'u2', T(10, 2), { durationMs: 20 }),
  span(P5, 'u3', T(11, 3), { durationMs: 30 }),
  span(P5, 'o1', T(10, 4), { statusCode: 'OK', durationMs: 40 }),
  span(P5, 'o2', T(10, 5), { statusCode: 'OK', durationMs: 50 }),
  span(P5, 'e1', T(10, 6), { statusCode: 'ERROR', durationMs: 60 }),
];

/**
 * Sampled spans. Stored and weighted numbers disagree on purpose: `a` and `b`
 * both have one error in two stored spans, 1 in 10 and 1 in 2 weighted. The
 * first three `web` spans carry no weight field, the others weight 1.
 */
const P6 = project(6);
const P6_SPANS: SpanRecord[] = [
  span(P6, 'w1', T(10, 10), { statusCode: 'OK', durationMs: 100, sampleWeight: 1 }),
  span(P6, 'w2', T(10, 20), { statusCode: 'ERROR', durationMs: 300, sampleWeight: 1 }),
  span(P6, 'w3', T(11, 5), { statusCode: 'ERROR', durationMs: 200, sampleWeight: 10, attributes: { region: 'eu' } }),
  ...[10, 20, 30, 40, 50].map((durationMs, i) =>
    span(P6, `web${i + 1}`, T(10, 30 + i), { serviceName: 'web', statusCode: 'OK', durationMs, ...(i >= 3 ? { sampleWeight: 1 } : {}) })),
  span(P6, 'a-err', T(10, 40), { serviceName: 'a', statusCode: 'ERROR', durationMs: 5, sampleWeight: 1 }),
  span(P6, 'a-ok', T(10, 40), { serviceName: 'a', statusCode: 'OK', durationMs: 5, sampleWeight: 9 }),
  span(P6, 'b-err', T(10, 40), { serviceName: 'b', statusCode: 'ERROR', durationMs: 5, sampleWeight: 1 }),
  span(P6, 'b-ok', T(10, 40), { serviceName: 'b', statusCode: 'OK', durationMs: 5, sampleWeight: 1 }),
];

/** The spans of P6 without their weights: what the percentiles of P6 must be. */
const P8 = project(8);
const P8_SPANS: SpanRecord[] = P6_SPANS.map(({ sampleWeight: _weight, ...s }) => ({ ...s, projectId: P8, spanId: `${s.spanId}-plain` }));

/** Fractional weights; by stored spans `n` would have the higher average and sum. */
const P7 = project(7);
const P7_SPANS: SpanRecord[] = [
  span(P7, 'f1', T(10, 1), { serviceName: 'half', durationMs: 10, sampleWeight: 2.5 }),
  span(P7, 'm1', T(10, 2), { serviceName: 'm', durationMs: 100, sampleWeight: 0.5 }),
  span(P7, 'm2', T(10, 3), { serviceName: 'm', durationMs: 200, sampleWeight: 1.5 }),
  span(P7, 'n1', T(10, 4), { serviceName: 'n', durationMs: 160 }),
  span(P7, 'n2', T(10, 5), { serviceName: 'n', durationMs: 160 }),
];

/** Groups by service of 5, 3, 2, 1 and 1 spans. */
const AP = '00000000-0000-4000-8000-0000000f0806';
const AP_SPANS: SpanRecord[] = Object.entries({ a: 5, b: 3, c: 2, d: 1, e: 1 }).flatMap(([serviceName, n]) =>
  Array.from({ length: n }, (_, i) => span(AP, `ap-${serviceName}${i}`, T(10, i), { serviceName, durationMs: 10 })));
/** `w` stores 3 spans that stand for 30, `v` stores 10. */
const AW = '00000000-0000-4000-8000-0000000f0807';
const AW_SPANS: SpanRecord[] = [
  ...[1, 2, 3].map((i) => span(AW, `aw-w${i}`, T(10, i), { serviceName: 'w', sampleWeight: 10 })),
  ...Array.from({ length: 10 }, (_, i) => span(AW, `aw-v${i}`, T(10, i), { serviceName: 'v' })),
];
const AR = '00000000-0000-4000-8000-0000000f0808';
const AR_SPANS: SpanRecord[] = [
  span(AR, 'ar1', T(10, 1), { attributes: { region: 'eu' } }),
  span(AR, 'ar2', T(11, 2), { attributes: { region: 'eu' } }),
  span(AR, 'ar3', T(10, 3), { attributes: { zone: 'x' } }),
];

const iso = (ms: number): string => new Date(ms).toISOString();
const H10 = iso(T(10, 0));
const H11 = iso(T(11, 0));
/** Series points as `[bucket start ISO, count, errorCount]`. */
const points = (series: SpanAggregateSeriesPoint[] | undefined): [string, number, number][] =>
  (series ?? []).map((p) => [p.time.toISOString(), p.count, p.errorCount]);

type Row = { values: Array<string | null>; count: number };
const rows = (r: SpanAggregateResult): Row[] => r.groups.map((g) => ({ values: g.values, count: g.count }));

export function describeSpanAggregateConformance(ctx: ConformanceContext): void {
  describe('span aggregate', () => {
    const seeded = new Map<string, Promise<void>>();
    const seed = (name: string, spans: SpanRecord[]): Promise<void> => {
      let p = seeded.get(name);
      if (!p) {
        p = (async () => {
          const result = await ctx.subject().ingestSpans(spans.map((s) => structuredClone(s)));
          expect(result.failed).toBe(0);
        })();
        seeded.set(name, p);
      }
      return p;
    };
    const seedMain = async (): Promise<void> => {
      await seed('p1', P1_SPANS);
      await seed('p2', P2_SPANS);
    };

    const agg = async (params: Partial<SpanAggregateParams>): Promise<SpanAggregateResult> => {
      await seedMain();
      return ctx.subject().aggregateSpans({ projectId: P1, ...DAY_RANGE, ...params } as SpanAggregateParams);
    };

    it('SA01 no group-by: one group over every span, none for an empty range', async () => {
      const all = await agg({});
      expect(rows(all)).toEqual([{ values: [], count: 108 }]);
      expect(all.totalGroups).toBe(1);
      const empty = await agg({ from: new Date(T(9, 0)), to: new Date(T(9, 30)) });
      expect(empty.groups).toEqual([]);
      expect(empty.totalGroups).toBe(0);
    });

    it('SA02 by service: count order, ties in byte order, every measure', async () => {
      const r = await agg({ groupBy: [{ field: 'service' }] });
      expect(rows(r)).toEqual([
        { values: ['bulk'], count: 100 },
        { values: ['api'], count: 4 },
        { values: ['web'], count: 2 },
        { values: ['worker'], count: 2 },
      ]);
      expect(r.totalGroups).toBe(4);
      const api = r.groups[1];
      expect(api.errorCount).toBe(2);
      expect(api.sumMs).toBe(950);
      expectMs(api.avgMs, 237.5, 0.01, 'api avgMs');
      expect(r.groups[3].errorCount).toBe(1);
    });

    it('SA03 orderBy errorRate, ties by values', async () => {
      const r = await agg({ groupBy: [{ field: 'service' }], orderBy: 'errorRate', serviceName: NOT_BULK });
      expect(r.groups.map((g) => g.values[0])).toEqual(['api', 'worker', 'web']);
    });

    it('SA04 orderBy sumMs', async () => {
      const r = await agg({ groupBy: [{ field: 'service' }], orderBy: 'sumMs', serviceName: NOT_BULK });
      expect(r.groups.map((g) => [g.values[0], g.sumMs])).toEqual([['worker', 2020], ['api', 950], ['web', 20]]);
    });

    it('SA05 two dimensions', async () => {
      const r = await agg({ groupBy: [{ field: 'service' }, { field: 'kind' }], serviceName: NOT_BULK });
      expect(rows(r)).toEqual([
        { values: ['api', 'SERVER'], count: 4 },
        { values: ['web', 'CLIENT'], count: 2 },
        { values: ['worker', 'CONSUMER'], count: 2 },
      ]);
      expect(r.totalGroups).toBe(3);
      const byStatus = await agg({ groupBy: [{ field: 'operation' }, { field: 'status' }], serviceName: NOT_BULK });
      expect(rows(byStatus)).toEqual([
        { values: ['GET /users', 'OK'], count: 2 },
        { values: ['GET /users', 'ERROR'], count: 2 },
        { values: ['job run', 'ERROR'], count: 1 },
        { values: ['GET /users', 'UNSET'], count: 1 },
        { values: ['POST /orders', 'OK'], count: 1 },
        { values: ['job run', 'OK'], count: 1 },
      ].sort((a, b) => b.count - a.count || cmpValues(a.values, b.values)));
    });

    it('SA06 an attribute: the null group first when it is the biggest', async () => {
      const r = await agg({ groupBy: [{ attribute: 'http.status_code' }], serviceName: NOT_BULK });
      expect(rows(r)).toEqual([
        { values: [null], count: 4 },
        { values: ['200'], count: 2 },
        { values: ['404'], count: 1 },
        { values: ['500'], count: 1 },
      ]);
      expect(r.totalGroups).toBe(4);
    });

    it('SA07 mixed value types under one key are one group', async () => {
      const cache = await agg({ groupBy: [{ attribute: 'cache.hit' }], serviceName: NOT_BULK });
      expect(rows(cache)).toEqual([{ values: [null], count: 6 }, { values: ['true'], count: 2 }]);
      const status = await agg({ groupBy: [{ attribute: 'http.status_code' }], serviceName: ['api'], operationName: 'GET /users' });
      expect(rows(status)).toEqual([{ values: ['200'], count: 2 }, { values: ['500'], count: 1 }]);
    });

    it('SA08 nested paths and resource attributes, null last in ties', async () => {
      const nested = await agg({ groupBy: [{ attribute: 'http.status_code' }], serviceName: ['web'] });
      expect(rows(nested)).toEqual([{ values: ['404'], count: 1 }, { values: [null], count: 1 }]);
      const env = await agg({ groupBy: [{ attribute: 'resource.deployment.environment' }], serviceName: NOT_BULK });
      expect(rows(env)).toEqual([
        { values: ['prod'], count: 4 },
        { values: ['staging'], count: 2 },
        { values: [null], count: 2 },
      ]);
    });

    it('SA09 filters narrow the aggregate', async () => {
      const exact = await agg({
        serviceName: 'worker',
        operationName: 'job run',
        kind: 'CONSUMER',
        statusCode: 'ERROR',
        attributeFilters: [{ key: 'queue.name', op: 'equals', value: 'a_b', include_missing: false }],
      });
      expect(rows(exact)).toEqual([{ values: [], count: 1 }]);
      const wildcard = await agg({
        groupBy: [{ attribute: 'queue.name' }],
        attributeFilters: [{ key: 'queue.name', op: 'equals', value: 'a_b', include_missing: false }],
      });
      expect(rows(wildcard)).toEqual([{ values: ['a_b'], count: 1 }]);
      const slow = await agg({ minDurationMs: 100, serviceName: NOT_BULK });
      expect(rows(slow)).toEqual([{ values: [], count: 4 }]);
      const fast = await agg({ maxDurationMs: 20, serviceName: NOT_BULK, groupBy: [{ field: 'service' }] });
      expect(rows(fast)).toEqual([{ values: ['web'], count: 2 }, { values: ['worker'], count: 1 }]);
    });

    it('SA10 inclusive range ends and project isolation', async () => {
      const edges = await agg({ from: new Date(T(10, 0, 0)), to: new Date(T(10, 1, 39)), serviceName: 'bulk' });
      expect(rows(edges)).toEqual([{ values: [], count: 100 }]);
      const inner = await agg({ from: new Date(T(10, 0, 0) + 1), to: new Date(T(10, 1, 39) - 1), serviceName: 'bulk' });
      expect(rows(inner)).toEqual([{ values: [], count: 98 }]);
      const p2 = await agg({ projectId: P2, groupBy: [{ field: 'service' }] });
      expect(rows(p2)).toEqual([{ values: ['api'], count: 1 }]);
      const both = await agg({ projectId: [P1, P2], groupBy: [{ field: 'service' }], serviceName: ['api'] });
      expect(rows(both)).toEqual([{ values: ['api'], count: 5 }]);
      const none = await agg({ projectId: project(99) });
      expect(none).toMatchObject({ groups: [], totalGroups: 0 });
    });

    it('SA11 percentiles and their label', async () => {
      const r = await agg({ groupBy: [{ field: 'service' }], serviceName: 'bulk' });
      expect(r.groups).toHaveLength(1);
      const g = r.groups[0];
      expect(g.count).toBe(100);
      expect(g.sumMs).toBe(5050);
      expectMs(g.avgMs, 50.5, 0.01, 'avgMs');
      expectMs(g.p50Ms, 50.5, 1.5, 'p50Ms');
      expectMs(g.p95Ms, 95.05, 1.5, 'p95Ms');
      expectMs(g.p99Ms, 99.01, 1.5, 'p99Ms');
      expect(r.percentiles).toBe(ctx.engine === 'mongodb' ? 'approximate' : 'exact');
      const byP95 = await agg({ groupBy: [{ field: 'service' }], orderBy: 'p95Ms' });
      expect(byP95.groups[0].values).toEqual(['worker']);
    });

    it('SA14 percentiles labelled exact are the interpolated ones, whatever the order', async () => {
      // p * (n - 1) interpolated between its two neighbours; [p50, p95, p99] per group, worked out by hand.
      const byService: Record<string, number[]> = {
        api: [200, 470, 494], // 50, 100, 300, 500
        bulk: [50.5, 95.05, 99.01], // 1 to 100
        web: [10, 10, 10], // 10, 10
        worker: [1010, 1901, 1980.2], // 20, 2000
      };
      const byCode: Record<string, number[]> = {
        null: [35, 1707.5, 1941.5], // 10, 20, 50, 2000
        '200': [200, 290, 298], // 100, 300
        '404': [10, 10, 10],
        '500': [500, 500, 500],
      };
      const check = (r: SpanAggregateResult, expected: Record<string, number[]>): void => {
        expect(r.groups.map((g) => String(g.values[0])).sort()).toEqual(Object.keys(expected).sort());
        // Only MongoDB may answer with approximate percentiles here (SA11 pins the label).
        expect(r.percentiles).toBe(ctx.engine === 'mongodb' ? 'approximate' : 'exact');
        if (r.percentiles !== 'exact') return;
        for (const g of r.groups) {
          [g.p50Ms, g.p95Ms, g.p99Ms].forEach((p, i) => expectMs(p, expected[String(g.values[0])][i], 1e-6, `${String(g.values[0])} percentile ${i}`));
        }
      };
      for (const orderBy of ['count', 'errorRate', 'sumMs', 'p50Ms', 'p99Ms'] as const) {
        check(await agg({ groupBy: [{ field: 'service' }], orderBy }), byService);
        check(await agg({ groupBy: [{ attribute: 'http.status_code' }], serviceName: NOT_BULK, orderBy }), byCode);
      }
    });

    it('SA12 high cardinality: totalGroups is capped, the first groups in tie order', async () => {
      await seed('p3', P3_SPANS);
      const params = { projectId: P3, ...P3_RANGE, groupBy: [{ attribute: 'req.id' }] } as SpanAggregateParams;
      const r = await ctx.subject().aggregateSpans(params);
      expect(r.totalGroups).toBe(10_000);
      expect(rows(r)).toEqual(Array.from({ length: 20 }, (_, i) => ({ values: [reqId(i + 1)], count: 1 })));
      const wide = await ctx.subject().aggregateSpans({ ...params, limit: 100_000 });
      expect(wide.groups).toHaveLength(100);
      expect(wide.groups[99].values).toEqual([reqId(100)]);
    }, 120_000);

    it('SB01 series per group: epoch buckets, counts and errors', async () => {
      const r = await agg({ groupBy: [{ field: 'service' }], bucketSeconds: 3600, serviceName: NOT_BULK });
      expect(r.groups.map((g) => [g.values[0], points(g.series)])).toEqual([
        ['api', [[H10, 2, 1], [H11, 2, 1]]],
        ['web', [[H10, 1, 0], [H11, 1, 0]]],
        ['worker', [[H10, 1, 0], [H11, 1, 1]]],
      ]);
    });

    it('SB02 only the returned groups get a series', async () => {
      const r = await agg({ groupBy: [{ field: 'service' }], bucketSeconds: 3600, serviceName: NOT_BULK, limit: 1 });
      expect(r.groups.map((g) => [g.values[0], points(g.series)])).toEqual([['api', [[H10, 2, 1], [H11, 2, 1]]]]);
      expect(r.totalGroups).toBe(3);
    });

    it('SB03 the null group has its own series', async () => {
      const r = await agg({ groupBy: [{ attribute: 'http.status_code' }], bucketSeconds: 3600, serviceName: NOT_BULK });
      expect(r.groups[0].values).toEqual([null]);
      expect(points(r.groups[0].series)).toEqual([[H10, 2, 0], [H11, 2, 1]]);
      expect(r.groups.map((g) => [g.values[0], points(g.series)]).slice(1)).toEqual([
        ['200', [[H10, 2, 1]]],
        ['404', [[H11, 1, 0]]],
        ['500', [[H11, 1, 1]]],
      ]);
    });

    it('SB04 series counts add up to the group count, point percentiles', async () => {
      const r = await agg({ groupBy: [{ field: 'service' }], bucketSeconds: 60 });
      expect(r.groups).toHaveLength(4);
      for (const g of r.groups) {
        expect(g.series!.reduce((sum, p) => sum + p.count, 0), String(g.values[0])).toBe(g.count);
        expect(g.series!.reduce((sum, p) => sum + p.errorCount, 0), String(g.values[0])).toBe(g.errorCount);
        const times = g.series!.map((p) => p.time.getTime());
        expect(times, 'ascending').toEqual([...times].sort((a, b) => a - b));
      }
      const bulk = r.groups.find((g) => g.values[0] === 'bulk')!;
      expect(points(bulk.series)).toEqual([[iso(T(10, 0)), 60, 0], [iso(T(10, 1)), 40, 0]]);
      expectMs(bulk.series![0].p50Ms, 30.5, 1.5, 'first minute p50');
      expectMs(bulk.series![1].p95Ms, 98.05, 1.5, 'second minute p95');
      expect(bulk.series![0].p50Ms <= bulk.series![0].p95Ms && bulk.series![0].p95Ms <= bulk.series![0].p99Ms).toBe(true);
    });

    it('SB05 buckets are epoch multiples, not aligned on from; range ends inclusive', async () => {
      const series = async (from: number, to: number) =>
        (await agg({ groupBy: [{ field: 'service' }], bucketSeconds: 3600, serviceName: ['web'], from: new Date(from), to: new Date(to) }))
          .groups.map((g) => points(g.series));
      expect(await series(T(10, 20), T(11, 50))).toEqual([[[H10, 1, 0], [H11, 1, 0]]]);
      expect(await series(T(10, 40), T(11, 50))).toEqual([[[H10, 1, 0], [H11, 1, 0]]]);
      expect(await series(T(10, 40) + 1, T(11, 50) - 1)).toEqual([]);
      const odd = await agg({ groupBy: [{ field: 'service' }], bucketSeconds: 5400, serviceName: ['api'] });
      // 5,400 s buckets start at epoch multiples (09:00, 10:30 UTC), so a1 at 10:10 falls in a bucket that starts before `from`.
      expect(points(odd.groups[0].series)).toEqual([[iso(T(9, 0)), 1, 0], [iso(T(10, 30)), 3, 2]]);
    });

    it('SB06 zero dimensions with buckets: one group and its series', async () => {
      const r = await agg({ bucketSeconds: 3600, serviceName: NOT_BULK });
      expect(r.groups.map((g) => [g.values, g.count, points(g.series)])).toEqual([[[], 8, [[H10, 4, 1], [H11, 4, 2]]]]);
    });

    it('SB07 a null in one of two dimensions keeps the groups apart', async () => {
      const env = await agg({ groupBy: [{ field: 'service' }, { attribute: 'resource.deployment.environment' }], bucketSeconds: 3600, serviceName: NOT_BULK });
      expect(env.groups.map((g) => [g.values, points(g.series)])).toEqual([
        [['api', 'prod'], [[H10, 2, 1], [H11, 2, 1]]],
        [['web', null], [[H10, 1, 0], [H11, 1, 0]]],
        [['worker', 'staging'], [[H10, 1, 0], [H11, 1, 1]]],
      ]);
      const status = await agg({ groupBy: [{ field: 'service' }, { attribute: 'http.status_code' }], bucketSeconds: 3600, serviceName: NOT_BULK });
      expect(status.groups.map((g) => [g.values, points(g.series)])).toEqual([
        [['api', '200'], [[H10, 2, 1]]],
        [['worker', null], [[H10, 1, 0], [H11, 1, 1]]],
        [['api', '500'], [[H11, 1, 1]]],
        [['api', null], [[H11, 1, 0]]],
        [['web', '404'], [[H11, 1, 0]]],
        [['web', null], [[H10, 1, 0]]],
      ]);
    });

    it('SB08 without bucketSeconds no group has a series', async () => {
      const r = await agg({ groupBy: [{ field: 'service' }] });
      for (const g of r.groups) expect(g).not.toHaveProperty('series');
      const none = await agg({});
      expect(none.groups[0]).not.toHaveProperty('series');
    });

    it('SA13 keys with dots and operator-like keys', async () => {
      await seed('p4', P4_SPANS);
      const run = (attribute: string) =>
        ctx.subject().aggregateSpans({ projectId: P4, ...DAY_RANGE, groupBy: [{ attribute }] }).then(rows);
      expect(await run('a.b')).toEqual([
        { values: ['literal'], count: 1 },
        { values: ['nested'], count: 1 },
        { values: [null], count: 1 },
      ]);
      expect(await run('$x')).toEqual([{ values: [null], count: 2 }, { values: ['dollar'], count: 1 }]);
      expect(await run('x')).toEqual([{ values: [null], count: 2 }, { values: ['plain'], count: 1 }]);
    });

    const weighted = async (params: Partial<SpanAggregateParams>): Promise<SpanAggregateResult> => {
      await seed('p6', P6_SPANS);
      return ctx.subject().aggregateSpans({ projectId: P6, ...DAY_RANGE, ...params } as SpanAggregateParams);
    };

    it('SW10 counts, errors, sum and average are weighted, percentiles and stored are not', async () => {
      const r = await weighted({ groupBy: [{ field: 'service' }] });
      expect(r.groups.map((g) => [g.values[0], g.count, g.stored, g.errorCount, g.sumMs, g.estimated])).toEqual([
        ['api', 12, 3, 11, 2400, true],
        ['a', 10, 2, 1, 50, true],
        ['web', 5, 5, 0, 150, false],
        ['b', 2, 2, 1, 10, false],
      ]);
      const [api, , web] = r.groups;
      expectMs(api.avgMs, 200, 1e-9, 'api avgMs');
      expectMs(web.avgMs, 30, 1e-9, 'web avgMs');
      // Over the stored durations 100, 200 and 300; an engine with approximate
      // percentiles does not interpolate between so few values.
      if (r.percentiles === 'exact') [api.p50Ms, api.p95Ms, api.p99Ms].forEach((p, i) => expectMs(p, [200, 290, 298][i], 1e-6, `api percentile ${i}`));
      await seed('p8', P8_SPANS);
      const plain = await ctx.subject().aggregateSpans({ projectId: P8, ...DAY_RANGE, groupBy: [{ field: 'service' }] });
      const percentiles = (x: SpanAggregateResult) => Object.fromEntries(x.groups.map((g) => [g.values[0], [g.p50Ms, g.p95Ms, g.p99Ms]]));
      expect(percentiles(r)).toEqual(percentiles(plain));
      expect(r.percentiles).toBe(ctx.engine === 'mongodb' ? 'approximate' : 'exact');
      expect(plain.groups.map((g) => [g.values[0], g.count, g.stored, g.estimated])).toEqual([
        ['web', 5, 5, false], ['api', 3, 3, false], ['a', 2, 2, false], ['b', 2, 2, false],
      ]);
    });

    it('SW11 orderBy errorRate uses the weighted rate', async () => {
      const r = await weighted({ groupBy: [{ field: 'service' }], orderBy: 'errorRate' });
      expect(r.groups.map((g) => g.values[0])).toEqual(['api', 'b', 'a', 'web']);
      [11 / 12, 0.5, 0.1, 0].forEach((rate, i) => expectMs(r.groups[i].errorCount / r.groups[i].count, rate, 1e-6, `rate ${i}`));
      const byErrors = await weighted({ groupBy: [{ field: 'service' }], orderBy: 'errorCount' });
      expect(byErrors.groups.map((g) => [g.values[0], g.errorCount])).toEqual([['api', 11], ['a', 1], ['b', 1], ['web', 0]]);
    });

    it('SW12 the null group, two dimensions, an attribute and no dimension weigh the same way', async () => {
      const shape = (r: SpanAggregateResult) => r.groups.map((g) => [g.values, g.count, g.stored, g.errorCount, g.estimated]);
      expect(shape(await weighted({ groupBy: [{ attribute: 'region' }] }))).toEqual([
        [[null], 19, 11, 3, true],
        [['eu'], 10, 1, 10, true],
      ]);
      expect(shape(await weighted({ groupBy: [{ field: 'service' }, { field: 'status' }], serviceName: ['api', 'a'] }))).toEqual([
        [['api', 'ERROR'], 11, 2, 11, true],
        [['a', 'OK'], 9, 1, 0, true],
        [['a', 'ERROR'], 1, 1, 1, false],
        [['api', 'OK'], 1, 1, 0, false],
      ]);
      expect(shape(await weighted({}))).toEqual([[[], 29, 12, 13, true]]);
    });

    it('SW13 fractional weights, and the average and sum orders are weighted', async () => {
      await seed('p7', P7_SPANS);
      const run = (orderBy: SpanAggregateParams['orderBy']) =>
        ctx.subject().aggregateSpans({ projectId: P7, ...DAY_RANGE, groupBy: [{ field: 'service' }], orderBy });
      const byCount = await run('count');
      expect(byCount.groups.map((g) => [g.values[0], g.stored])).toEqual([['half', 1], ['m', 2], ['n', 2]]);
      expectMs(byCount.groups[0].count, 2.5, 1e-9, 'half count');
      expectMs(byCount.groups[1].count, 2, 1e-9, 'm count');
      const byAvg = await run('avgMs');
      expect(byAvg.groups.map((g) => g.values[0])).toEqual(['m', 'n', 'half']);
      expectMs(byAvg.groups[0].avgMs, 175, 1e-9, 'm avgMs');
      const bySum = await run('sumMs');
      expect(bySum.groups.map((g) => g.values[0])).toEqual(['m', 'n', 'half']);
      [350, 320, 25].forEach((sum, i) => expectMs(bySum.groups[i].sumMs, sum, 1e-9, `sum ${i}`));
    });

    it('SW14 the result is estimated when a returned group is', async () => {
      expect((await weighted({ groupBy: [{ field: 'service' }] })).estimated).toBe(true);
      expect((await weighted({ groupBy: [{ field: 'service' }], serviceName: ['web'] })).estimated).toBe(false);
      expect((await weighted({ serviceName: 'nobody' }))).toMatchObject({ groups: [], estimated: false });
    });

    it('SW15 totalGroups counts every group', async () => {
      const r = await weighted({ groupBy: [{ field: 'service' }], limit: 1 });
      expect(r.groups.map((g) => g.values[0])).toEqual(['api']);
      expect(r.totalGroups).toBe(4);
    });

    it('SW20 series points are weighted, carry the weighted average and the stored spans, and add up to the group', async () => {
      const r = await weighted({ groupBy: [{ field: 'service' }], bucketSeconds: 3600 });
      const of = (service: string) => r.groups.find((g) => g.values[0] === service)!;
      const api = of('api').series!;
      expect(api.map((p) => [p.time.toISOString(), p.count, p.stored, p.errorCount])).toEqual([[H10, 2, 2, 1], [H11, 10, 1, 10]]);
      api.forEach((p, i) => expectMs(p.avgMs, 200, 1e-9, `api point ${i} avgMs`));
      expect(api.reduce((sum, p) => sum + p.count, 0)).toBe(12);
      // Percentiles of the stored spans of the point.
      expect([api[1].p50Ms, api[1].p95Ms, api[1].p99Ms]).toEqual([200, 200, 200]);
      expect(of('a').series!.map((p) => [p.time.toISOString(), p.count, p.stored, p.errorCount, p.avgMs])).toEqual([[H10, 10, 2, 1, 5]]);
      // Mixed weights in one point: 100 ms at 0.5 and 200 ms at 1.5.
      await seed('p7', P7_SPANS);
      const m = await ctx.subject().aggregateSpans({ projectId: P7, ...DAY_RANGE, serviceName: 'm', bucketSeconds: 3600 });
      expect(m.groups[0].series).toHaveLength(1);
      expectMs(m.groups[0].series![0].avgMs, 175, 1e-9, 'm avgMs');
      expectMs(m.groups[0].series![0].count, 2, 1e-9, 'm count');
    });

    const BY_SERVICE = [{ field: 'service' as const }];
    const pinned = async (params: Partial<SpanAggregateParams>): Promise<SpanAggregateResult> => {
      await seed('ap', AP_SPANS);
      await seed('aw', AW_SPANS);
      await seed('ar', AR_SPANS);
      return ctx.subject().aggregateSpans({ projectId: AP, ...DAY_RANGE, groupBy: BY_SERVICE, ...params } as SpanAggregateParams);
    };
    const names = (r: SpanAggregateResult): string => r.groups.map((g) => String(g.values[0])).join(' ');

    it('AP01 orderDirection asc reverses the measure, ties stay in value order', async () => {
      expect(names(await pinned({}))).toBe('a b c d e');
      expect(names(await pinned({ orderDirection: 'desc' }))).toBe('a b c d e');
      const asc = await pinned({ orderDirection: 'asc' });
      expect([names(asc), asc.totalGroups]).toEqual(['d e c b a', 5]);
    });

    it('AP02 the limit cuts the ascending order', async () => {
      const r = await pinned({ orderDirection: 'asc', limit: 2 });
      expect([names(r), r.totalGroups]).toEqual(['d e', 5]);
    });

    it('AP03 minStored leaves small groups out before order, limit and totalGroups', async () => {
      const r = await pinned({ orderDirection: 'asc', limit: 2, minStored: 2 });
      expect([names(r), r.totalGroups]).toEqual(['c b', 3]);
      const one = await pinned({ groupBy: [], minStored: 12 });
      expect(rows(one)).toEqual([{ values: [], count: 12 }]);
      expect(await pinned({ groupBy: [], minStored: 13 })).toMatchObject({ groups: [], totalGroups: 0 });
    });

    it('AP04 onlyGroups restricts the groups and their total', async () => {
      const r = await pinned({ onlyGroups: [['b'], ['e']] });
      expect([rows(r), r.totalGroups]).toEqual([[{ values: ['b'], count: 3 }, { values: ['e'], count: 1 }], 2]);
      const filtered = await pinned({ onlyGroups: [['b'], ['e']], minStored: 2 });
      expect([names(filtered), filtered.totalGroups]).toEqual(['b', 1]);
    });

    it('AP05 a group that does not exist gives no group', async () => {
      expect(await pinned({ onlyGroups: [['zzz']] })).toMatchObject({ groups: [], totalGroups: 0 });
      // The values are bound, never part of the query.
      expect(await pinned({ onlyGroups: [["a') OR 1=1 --"]] })).toMatchObject({ groups: [], totalGroups: 0 });
    });

    it('AP06 onlyGroups names the null group of an attribute, two dimensions pair their values', async () => {
      const region = (onlyGroups: Array<Array<string | null>>, extra: Partial<SpanAggregateParams> = {}) =>
        pinned({ projectId: AR, groupBy: [{ attribute: 'region' }], onlyGroups, ...extra });
      expect(rows(await region([[null]]))).toEqual([{ values: [null], count: 1 }]);
      const eu = await region([['eu']], { bucketSeconds: 3600 });
      expect(rows(eu)).toEqual([{ values: ['eu'], count: 2 }]);
      expect(points(eu.groups[0].series)).toEqual([[H10, 1, 0], [H11, 1, 0]]);
      const two = await pinned({
        projectId: AR, groupBy: [{ field: 'service' }, { attribute: 'region' }], onlyGroups: [['api', null], ['eu', 'api']],
      });
      expect(rows(two)).toEqual([{ values: ['api', null], count: 1 }]);
      expect(two.totalGroups).toBe(1);
    });

    it('AP07 ascending by a percentile is the descending order reversed', async () => {
      const params = { groupBy: BY_SERVICE, orderBy: 'p95Ms' as const };
      const desc = await agg(params);
      const asc = await agg({ ...params, orderDirection: 'asc' });
      expect(names(desc)).toBe('worker api bulk web');
      expect(asc.groups).toEqual([...desc.groups].reverse());
      const pinnedAsc = await agg({ ...params, orderDirection: 'asc', onlyGroups: [['api'], ['web'], ['worker']], minStored: 3 });
      expect([names(pinnedAsc), pinnedAsc.totalGroups]).toEqual(['api', 1]);
    });

    it('AP08 minStored counts stored spans, not what they stand for', async () => {
      const all = await pinned({ projectId: AW });
      expect(all.groups.map((g) => [g.values[0], g.count, g.stored])).toEqual([['w', 30, 3], ['v', 10, 10]]);
      const r = await pinned({ projectId: AW, minStored: 10 });
      expect([names(r), r.totalGroups, r.estimated]).toEqual(['v', 1, false]);
    });

    it('SA15 spans without a status form the UNSET group, which its filter selects exactly', async () => {
      await seed('p5', P5_SPANS);
      const run = (params: Partial<SpanAggregateParams>) =>
        ctx.subject().aggregateSpans({ projectId: P5, ...DAY_RANGE, ...params } as SpanAggregateParams);
      const byStatus = await run({ groupBy: [{ field: 'status' }], bucketSeconds: 3600 });
      expect(rows(byStatus)).toEqual([
        { values: ['UNSET'], count: 3 },
        { values: ['OK'], count: 2 },
        { values: ['ERROR'], count: 1 },
      ]);
      expect(byStatus.totalGroups).toBe(3);
      expect(byStatus.groups[0].sumMs).toBe(60);
      expectMs(byStatus.groups[0].p50Ms, 20, 1.5, 'UNSET p50Ms');
      expect(points(byStatus.groups[0].series)).toEqual([[H10, 2, 0], [H11, 1, 0]]);
      // The filter of a group gives back its count, and a list of statuses their sum.
      for (const g of byStatus.groups) {
        const only = await run({ statusCode: g.values[0] as 'OK' });
        expect(rows(only), String(g.values[0])).toEqual([{ values: [], count: g.count }]);
      }
      expect(rows(await run({ statusCode: ['OK', 'UNSET'] }))).toEqual([{ values: [], count: 5 }]);
      const two = await run({ groupBy: [{ field: 'service' }, { field: 'status' }], statusCode: ['UNSET', 'ERROR'] });
      expect(rows(two)).toEqual([{ values: ['api', 'UNSET'], count: 3 }, { values: ['api', 'ERROR'], count: 1 }]);
    });
  });
}

/** Byte order of group values, `null` last (the contract tie order). */
function cmpValues(a: Array<string | null>, b: Array<string | null>): number {
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (x === null) return 1;
    if (y === null) return -1;
    return Buffer.compare(Buffer.from(x), Buffer.from(y));
  }
  return 0;
}
