// Trace lookup conformance (1.9.2): getSpansByTraceId and getTraceById take
// one project or a list, so a trace whose spans were sent to several projects
// of an organization reads whole. A span id stored more than once reads once
// (the copy stored last), and a span stored with microseconds reads its
// duration with the fraction. Every case writes under its own projects.

import { describe, expect, it } from 'vitest';
import type { SpanRecord, TraceRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';

const BASE = Date.UTC(2026, 0, 9, 9, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);
const project = (n: number): string => `00000000-0000-4000-8000-0000000e${String(5000 + n).padStart(4, '0')}`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function span(projectId: string, traceId: string, spanId: string, from: number, to: number, extra: Partial<SpanRecord> = {}): SpanRecord {
  return {
    time: at(from),
    spanId,
    traceId,
    projectId,
    serviceName: 'api',
    operationName: 'GET /orders',
    startTime: at(from),
    endTime: at(to),
    durationMs: to - from,
    kind: 'SERVER',
    statusCode: 'OK',
    ...extra,
  };
}

function summary(projectId: string, traceId: string, from: number, to: number, spanCount: number, extra: Partial<TraceRecord> = {}): TraceRecord {
  return {
    traceId,
    projectId,
    serviceName: 'api',
    startTime: at(from),
    endTime: at(to),
    durationMs: to - from,
    spanCount,
    error: false,
    ...extra,
  };
}

export function describeTraceLookupConformance(ctx: ConformanceContext): void {
  describe('trace lookup', () => {
    it('TL01 spans of several projects read in one call, each with its project', async () => {
      const [web, api, other] = [project(1), project(2), project(3)];
      expect((await ctx.subject().ingestSpans([
        span(web, 'tl01', 'w1', 0, 100, { serviceName: 'web', kind: 'CLIENT' }),
        span(api, 'tl01', 'a1', 10, 90, { parentSpanId: 'w1' }),
        span(other, 'tl01', 'x1', 20, 30),
      ])).failed).toBe(0);
      const spans = await ctx.subject().getSpansByTraceId('tl01', [web, api]);
      expect(spans.map((s) => [s.spanId, s.projectId, s.parentSpanId ?? null])).toEqual([
        ['w1', web, null],
        ['a1', api, 'w1'],
      ]);
      expect((await ctx.subject().getSpansByTraceId('tl01', api)).map((s) => s.spanId)).toEqual(['a1']);
    });

    it('TL02 a span id stored twice reads once, the copy stored last', async () => {
      const p = project(4);
      expect((await ctx.subject().ingestSpans([
        span(p, 'tl02', 'root', 0, 50),
        span(p, 'tl02', 'dup', 10, 20, { operationName: 'first copy' }),
      ])).failed).toBe(0);
      await pause(20);
      expect((await ctx.subject().ingestSpans([span(p, 'tl02', 'dup', 5, 40, { operationName: 'second copy' })])).failed).toBe(0);
      const spans = await ctx.subject().getSpansByTraceId('tl02', p);
      expect(spans.map((s) => [s.spanId, s.operationName])).toEqual([
        ['root', 'GET /orders'],
        ['dup', 'second copy'],
      ]);
    });

    it('TL03 the limit counts span ids, not stored copies', async () => {
      const [p, q] = [project(5), project(6)];
      expect((await ctx.subject().ingestSpans([
        span(p, 'tl03', 'a', 0, 10),
        span(p, 'tl03', 'a', 1, 10),
        span(q, 'tl03', 'a', 2, 10),
        span(p, 'tl03', 'b', 3, 10),
        span(q, 'tl03', 'c', 4, 10),
      ])).failed).toBe(0);
      const limited = await ctx.subject().getSpansByTraceId('tl03', [p, q], { limit: 2 });
      expect(limited).toHaveLength(2);
      expect(new Set(limited.map((s) => s.spanId)).size).toBe(2);
      expect((await ctx.subject().getSpansByTraceId('tl03', [p, q])).map((s) => s.spanId).sort()).toEqual(['a', 'b', 'c']);
    });

    it('TL04 the summaries of several projects merge into one', async () => {
      const [web, api] = [project(7), project(8)];
      await ctx.subject().upsertTraces([
        summary(api, 'tl04', 20, 400, 5, { serviceName: 'api', error: true }),
        summary(web, 'tl04', 0, 300, 2, { serviceName: 'web', rootServiceName: 'web', rootOperationName: 'page load' }),
      ]);
      const merged = await ctx.subject().getTraceById('tl04', [api, web]);
      expect(merged && {
        projectId: merged.projectId,
        serviceName: merged.serviceName,
        startTime: merged.startTime.toISOString(),
        endTime: merged.endTime.toISOString(),
        durationMs: merged.durationMs,
        spanCount: merged.spanCount,
        error: merged.error,
        rootServiceName: merged.rootServiceName ?? null,
        rootOperationName: merged.rootOperationName ?? null,
      }).toEqual({
        projectId: web,
        serviceName: 'web',
        startTime: at(0).toISOString(),
        endTime: at(400).toISOString(),
        durationMs: 400,
        spanCount: 7,
        error: true,
        rootServiceName: 'web',
        rootOperationName: 'page load',
      });
      expect((await ctx.subject().getTraceById('tl04', api))?.spanCount).toBe(5);
      expect(await ctx.subject().getTraceById('tl04', [project(9)])).toBeNull();
    });

    it('TL05 microseconds read back as a fractional duration, without them the whole milliseconds', async () => {
      const p = project(10);
      expect((await ctx.subject().ingestSpans([
        span(p, 'tl05', 'fast', 0, 0, { durationMs: 0, durationUs: 412 }),
        span(p, 'tl05', 'slow', 1, 3, { durationMs: 2, durationUs: 2750 }),
        span(p, 'tl05', 'plain', 2, 9),
      ])).failed).toBe(0);
      const spans = await ctx.subject().getSpansByTraceId('tl05', p);
      expect(spans.map((s) => [s.spanId, s.durationMs])).toEqual([
        ['fast', 0.412],
        ['slow', 2.75],
        ['plain', 7],
      ]);
      expect(spans.every((s) => s.durationUs === undefined)).toBe(true);
    });
  });
}
