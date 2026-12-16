// Span sample weight conformance: how many spans a stored one stands for
// (1 / sampling probability). The weight is stored on the span and read back,
// 1 for a span stored without one. Every case reads its own projects.

import { describe, expect, it } from 'vitest';
import type { SpanRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';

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
  });
}
