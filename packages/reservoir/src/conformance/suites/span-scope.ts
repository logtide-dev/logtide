// Span instrumentation scope conformance: the OTLP scope name and version a
// span was recorded with are stored on the span and read back by
// getSpansByTraceId and querySpans; a span without a scope reads back
// undefined for both. Every case writes under its own project.

import { describe, expect, it } from 'vitest';
import type { SpanRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';

const BASE = Date.UTC(2026, 0, 8, 9, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);
const project = (n: number): string => `00000000-0000-4000-8000-0000000f${String(n).padStart(4, '0')}`;

function span(projectId: string, traceId: string, spanId: string, extra: Partial<SpanRecord> = {}): SpanRecord {
  return {
    time: at(0),
    spanId,
    traceId,
    projectId,
    serviceName: 'api',
    operationName: 'SELECT orders',
    startTime: at(0),
    endTime: at(25),
    durationMs: 25,
    kind: 'CLIENT',
    statusCode: 'OK',
    ...extra,
  };
}

const scopeOf = (s: SpanRecord) => ({ scopeName: s.scopeName, scopeVersion: s.scopeVersion });

export function describeSpanScopeConformance(ctx: ConformanceContext): void {
  describe('span instrumentation scope', () => {
    it('SC01 scope name and version read back by trace id', async () => {
      const p = project(1);
      const result = await ctx.subject().ingestSpans([span(p, 'sc01', 'sc01-a', { scopeName: 'otel-pg', scopeVersion: '0.51.0' })]);
      expect(result.failed).toBe(0);
      const spans = await ctx.subject().getSpansByTraceId('sc01', p);
      expect(spans.map(scopeOf)).toEqual([{ scopeName: 'otel-pg', scopeVersion: '0.51.0' }]);
    });

    it('SC02 a span without a scope reads back undefined for both', async () => {
      const p = project(2);
      const result = await ctx.subject().ingestSpans([span(p, 'sc02', 'sc02-a')]);
      expect(result.failed).toBe(0);
      const spans = await ctx.subject().getSpansByTraceId('sc02', p);
      expect(spans).toHaveLength(1);
      expect(spans[0].scopeName).toBeUndefined();
      expect(spans[0].scopeVersion).toBeUndefined();
    });

    it('SC03 querySpans returns the scope too', async () => {
      const p = project(3);
      const result = await ctx.subject().ingestSpans([
        span(p, 'sc03', 'sc03-a', { scopeName: 'otel-pg', scopeVersion: '0.51.0' }),
        span(p, 'sc03', 'sc03-b', { startTime: at(30), endTime: at(40), durationMs: 10, time: at(30) }),
      ]);
      expect(result.failed).toBe(0);
      const { spans } = await ctx.subject().querySpans({ projectId: p, from: at(-1000), to: at(1000), sortBy: 'start_time', sortOrder: 'asc' });
      expect(spans.map((s) => ({ spanId: s.spanId, ...scopeOf(s) }))).toEqual([
        { spanId: 'sc03-a', scopeName: 'otel-pg', scopeVersion: '0.51.0' },
        { spanId: 'sc03-b', scopeName: undefined, scopeVersion: undefined },
      ]);
    });

    it('SC04 limit returns the earliest spans by start time', async () => {
      const p = project(4);
      const batch = [6, 2, 5, 0, 3, 1, 4].map((i) => span(p, 'sc04', `a${i}`, { startTime: at(i * 10), endTime: at(i * 10 + 5), time: at(i * 10) }));
      expect((await ctx.subject().ingestSpans(batch)).failed).toBe(0);
      const limited = await ctx.subject().getSpansByTraceId('sc04', p, { limit: 3 });
      expect(limited.map((s) => s.spanId)).toEqual(['a0', 'a1', 'a2']);
    });

    it('SC05 no options returns every span', async () => {
      const p = project(5);
      const batch = [0, 1, 2, 3, 4, 5, 6].map((i) => span(p, 'sc05', `b${i}`, { startTime: at(i * 10), endTime: at(i * 10 + 5), time: at(i * 10) }));
      expect((await ctx.subject().ingestSpans(batch)).failed).toBe(0);
      expect(await ctx.subject().getSpansByTraceId('sc05', p)).toHaveLength(7);
    });

    it('SC06 equal start times come back ordered by span id', async () => {
      const p = project(6);
      const batch = ['c3', 'c1', 'c2'].map((id) => span(p, 'sc06', id));
      expect((await ctx.subject().ingestSpans(batch)).failed).toBe(0);
      const spans = await ctx.subject().getSpansByTraceId('sc06', p);
      expect(spans.map((s) => s.spanId)).toEqual(['c1', 'c2', 'c3']);
      const limited = await ctx.subject().getSpansByTraceId('sc06', p, { limit: 2 });
      expect(limited.map((s) => s.spanId)).toEqual(['c1', 'c2']);
    });

    it('SC07 an empty scope name or version reads back undefined', async () => {
      const p = project(7);
      const result = await ctx.subject().ingestSpans([
        span(p, 'sc07', 'sc07-a', { scopeName: '', scopeVersion: '' }),
        span(p, 'sc07', 'sc07-b', { scopeName: 'otel-pg', scopeVersion: '', startTime: at(30), endTime: at(40), durationMs: 10, time: at(30) }),
      ]);
      expect(result.failed).toBe(0);
      const spans = await ctx.subject().getSpansByTraceId('sc07', p);
      expect(spans.map((s) => ({ spanId: s.spanId, ...scopeOf(s) }))).toEqual([
        { spanId: 'sc07-a', scopeName: undefined, scopeVersion: undefined },
        { spanId: 'sc07-b', scopeName: 'otel-pg', scopeVersion: undefined },
      ]);
    });
  });
}
