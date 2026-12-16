// getSpanHeatmap conformance (span analytics 1.9): span counts per
// (epoch-aligned time bucket of the span `time`, upper-inclusive latency
// bucket over LATENCY_HISTOGRAM_BOUNDS_MS, 16 the overflow), non-empty cells
// only, ordered by time then bucket; the span filters, the inclusive range
// and project isolation as in querySpans. Every case reads its own projects.

import { describe, expect, it } from 'vitest';
import { LATENCY_HISTOGRAM_BOUNDS_MS } from '../../core/constants.js';
import type { SpanHeatmap, SpanHeatmapParams, SpanRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';

const T = (hh: number, mm: number, ss = 0): number => Date.UTC(2026, 0, 9, hh, mm, ss);
const project = (n: number): string => `00000000-0000-4000-8000-0000000f${String(500 + n).padStart(4, '0')}`;

const P1 = project(1);
const P2 = project(2);
const RANGE = { from: new Date(T(10, 0)), to: new Date(T(10, 10)) };
const FUTURE = Date.UTC(2099, 0, 1, 0, 0, 0);
const PAST = Date.UTC(1970, 0, 1, 0, 0, 1);

let seq = 0;
function span(projectId: string, at: number, durationMs: number, extra: Partial<SpanRecord> = {}): SpanRecord {
  const id = `hm-${++seq}`;
  return {
    time: new Date(at),
    spanId: id,
    traceId: `t-${id}`,
    projectId,
    serviceName: 'api',
    operationName: 'GET /a',
    startTime: new Date(at),
    endTime: new Date(at + durationMs),
    durationMs,
    kind: 'SERVER',
    statusCode: 'OK',
    attributes: { route: '/a' },
    ...extra,
  };
}

const WORKER: Partial<SpanRecord> = { serviceName: 'worker', operationName: 'job', kind: 'CONSUMER', attributes: { route: '/w' } };

const SPANS: SpanRecord[] = [
  ...[0, 1, 2, 60_000, 60_001].map((d) => span(P1, T(10, 0, 10), d)),
  span(P1, T(10, 5), 5, WORKER),
  span(P1, T(10, 5), 6, WORKER),
  span(P1, T(10, 7), 200, { statusCode: 'ERROR', attributes: { route: '/b' } }),
  // Clock skew: these never show up in a normal range.
  span(P1, FUTURE, 40),
  span(P1, PAST, 40),
  span(P2, T(10, 1), 3),
];

/** Sampled spans in one minute: 3 and 1 in the first latency bucket, 4 in the one of 300 ms. */
const P3 = '00000000-0000-4000-8000-0000000f0802';
const P3_SPANS: SpanRecord[] = [
  span(P3, T(10, 0, 10), 0, { sampleWeight: 3 }),
  span(P3, T(10, 0, 10), 1, { sampleWeight: 1 }),
  span(P3, T(10, 0, 20), 300, { sampleWeight: 4, statusCode: 'ERROR' }),
];

const iso = (ms: number): string => new Date(ms).toISOString();
type Cell = [string, number, number, number?];
/** Cells as `[time ISO, bucket, count]`, plus the error count when it is not 0. */
const cells = (h: SpanHeatmap): Cell[] =>
  h.cells.map((c) => (c.errorCount ? [c.time.toISOString(), c.bucket, c.count, c.errorCount] : [c.time.toISOString(), c.bucket, c.count]));

const H0 = iso(T(10, 0));
const H5 = iso(T(10, 5));
const P1_CELLS: Cell[] = [
  [H0, 0, 2],
  [H0, 1, 1],
  [H0, 15, 1],
  [H0, 16, 1],
  [H5, 2, 1],
  [H5, 3, 1],
  [H5, 7, 1, 1],
];

export function describeSpanHeatmapConformance(ctx: ConformanceContext): void {
  describe('span heatmap', () => {
    let seeded: Promise<void> | null = null;
    const heatmap = async (params: Partial<SpanHeatmapParams>): Promise<SpanHeatmap> => {
      seeded ??= (async () => {
        const result = await ctx.subject().ingestSpans(SPANS.map((s) => structuredClone(s)));
        expect(result.failed).toBe(0);
      })();
      await seeded;
      return ctx.subject().getSpanHeatmap({ projectId: P1, ...RANGE, bucketSeconds: 300, ...params } as SpanHeatmapParams);
    };

    it('SH01 cells per time bucket and upper-inclusive latency bucket', async () => {
      const h = await heatmap({});
      expect(h.bounds).toEqual([...LATENCY_HISTOGRAM_BOUNDS_MS]);
      expect(cells(h)).toEqual(P1_CELLS);
    });

    it('SH02 zero and overflow durations are counted', async () => {
      const h = await heatmap({ maxDurationMs: 0 });
      expect(cells(h)).toEqual([[H0, 0, 1]]);
      const over = await heatmap({ minDurationMs: 60_001 });
      expect(cells(over)).toEqual([[H0, 16, 1]]);
      const total = (await heatmap({})).cells.reduce((sum, c) => sum + c.count, 0);
      expect(total).toBe(8);
    });

    it('SH03 epoch-aligned buckets and inclusive range ends', async () => {
      // `from` 10 s after the bucket start: the bucket still starts at 10:00.
      const edges = await heatmap({ from: new Date(T(10, 0, 10)), to: new Date(T(10, 7)), bucketSeconds: 600 });
      expect(cells(edges)).toEqual([[H0, 0, 2], [H0, 1, 1], [H0, 2, 1], [H0, 3, 1], [H0, 7, 1, 1], [H0, 15, 1], [H0, 16, 1]]);
      const inner = await heatmap({ from: new Date(T(10, 0, 10) + 1), to: new Date(T(10, 7) - 1), bucketSeconds: 600 });
      expect(cells(inner)).toEqual([[H0, 2, 1], [H0, 3, 1]]);
      // 420 s buckets are multiples of 420 s since the Unix epoch, not of the day.
      const size = 420_000;
      const start = (t: number): string => iso(Math.floor(t / size) * size);
      const odd = await heatmap({ bucketSeconds: 420 });
      expect(odd.cells.map((c) => c.time.toISOString())).toEqual([
        ...Array(4).fill(start(T(10, 0, 10))),
        start(T(10, 5)),
        start(T(10, 5)),
        start(T(10, 7)),
      ]);
    });

    it('SH04 every span filter narrows the cells', async () => {
      expect(cells(await heatmap({ serviceName: 'worker' }))).toEqual([[H5, 2, 1], [H5, 3, 1]]);
      expect(cells(await heatmap({ kind: 'SERVER' }))).toEqual(P1_CELLS.filter((c) => !(c[0] === H5 && c[1] < 7)));
      expect(cells(await heatmap({ statusCode: 'ERROR' }))).toEqual([[H5, 7, 1, 1]]);
      expect(cells(await heatmap({ attributeFilters: [{ key: 'route', op: 'equals', value: '/b', include_missing: false }] })))
        .toEqual([[H5, 7, 1, 1]]);
      expect(cells(await heatmap({ minDurationMs: 6 }))).toEqual([[H0, 15, 1], [H0, 16, 1], [H5, 3, 1], [H5, 7, 1, 1]]);
      expect(cells(await heatmap({ operationName: 'job', maxDurationMs: 5 }))).toEqual([[H5, 2, 1]]);
    });

    it('SH05 clock skewed spans stay out of a normal range', async () => {
      const h = await heatmap({ from: new Date(T(0, 0)), to: new Date(T(23, 59, 59)), bucketSeconds: 3600 });
      expect(h.cells.reduce((sum, c) => sum + c.count, 0)).toBe(8);
      const future = await heatmap({ from: new Date(FUTURE - 60_000), to: new Date(FUTURE + 60_000), bucketSeconds: 60 });
      expect(cells(future)).toEqual([[iso(FUTURE), 5, 1]]);
    });

    it('SH06 project isolation, a project list adds up', async () => {
      expect(cells(await heatmap({ projectId: P2 }))).toEqual([[H0, 2, 1]]);
      expect(cells(await heatmap({ projectId: [P1, P2] }))).toEqual([
        [H0, 0, 2], [H0, 1, 1], [H0, 2, 1], [H0, 15, 1], [H0, 16, 1], [H5, 2, 1], [H5, 3, 1], [H5, 7, 1, 1],
      ]);
      expect(cells(await heatmap({ projectId: project(99) }))).toEqual([]);
    });

    it('SH07 an empty range gives the bounds and no cell', async () => {
      const h = await heatmap({ from: new Date(T(9, 0)), to: new Date(T(9, 30)) });
      expect(h).toEqual({ bounds: [...LATENCY_HISTOGRAM_BOUNDS_MS], cells: [], estimated: false });
    });

    it('SW21 cells count by sample weight', async () => {
      expect((await ctx.subject().ingestSpans(P3_SPANS.map((s) => structuredClone(s)))).failed).toBe(0);
      const h = await heatmap({ projectId: P3, bucketSeconds: 60 });
      expect(h.cells).toEqual([
        { time: new Date(T(10, 0)), bucket: 0, count: 4, errorCount: 0 },
        { time: new Date(T(10, 0)), bucket: LATENCY_HISTOGRAM_BOUNDS_MS.indexOf(500), count: 4, errorCount: 4 },
      ]);
      expect(h.estimated).toBe(true);
      expect((await heatmap({})).estimated).toBe(false);
      // One whole span and one of weight 1 only: nothing is estimated.
      expect((await heatmap({ projectId: P3, minDurationMs: 1, maxDurationMs: 1 })).estimated).toBe(false);
    });
  });
}
