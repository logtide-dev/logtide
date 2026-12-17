// Lean reads of the span and trace lists: `omitEventsAndLinks` on querySpans
// leaves events and links out and changes nothing else (rows, order, total,
// hasMore); `skipTotal` on queryTraces returns the same page and the exact
// hasMore with no `total` (absent, never a number). Projects are this suite's
// own; the seed is written once, lazily, by the first case.

import { describe, expect, it } from 'vitest';
import type { SpanRecord, TraceRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';

const BASE = Date.UTC(2026, 0, 9, 10, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);
const project = (n: number): string => `00000000-0000-4000-8000-0000000f${String(900 + n).padStart(4, '0')}`;
const ORG = '00000000-0000-4000-8000-0000000f0f21';

const P1 = project(1);
const P2 = project(2);
const window = { from: at(-1000), to: at(60_000) };

const EVENTS = [{ name: 'exception', time: 1, attributes: { 'exception.message': 'boom' } }];
const LINKS = [{ traceId: 'lean-other', spanId: 'x1' }];

function span(projectId: string, n: number, extra: Partial<SpanRecord> = {}): SpanRecord {
  return {
    time: at(n * 100),
    spanId: `lean-s${n}`,
    traceId: `lean-t${n}`,
    projectId,
    serviceName: 'api',
    operationName: 'GET /a',
    startTime: at(n * 100),
    endTime: at(n * 100 + 10),
    durationMs: 10,
    kind: 'SERVER',
    statusCode: 'OK',
    attributes: { route: '/a' },
    resourceAttributes: { 'host.name': 'h1' },
    ...extra,
  };
}

function trace(projectId: string, n: number): TraceRecord {
  return {
    traceId: `lean-t${n}`,
    organizationId: ORG,
    projectId,
    serviceName: 'api',
    rootServiceName: 'api',
    rootOperationName: 'GET /a',
    startTime: at(n * 100),
    endTime: at(n * 100 + 10),
    durationMs: 10,
    spanCount: 1,
    error: false,
  };
}

const SPANS = [1, 2, 3, 4, 5].map((n) => span(P1, n, n % 2 === 1 ? { events: EVENTS, links: LINKS } : {}));
const TRACES = [1, 2, 3, 4, 5].map((n) => trace(P2, n));

export function describeLeanReadsConformance(ctx: ConformanceContext): void {
  describe('lean reads', () => {
    let seeded: Promise<void> | null = null;
    const seed = (): Promise<void> =>
      (seeded ??= (async () => {
        expect((await ctx.subject().ingestSpans(structuredClone(SPANS))).failed).toBe(0);
        await ctx.subject().upsertTraces(structuredClone([...TRACES, ...[1, 2, 3, 4, 5].map((n) => trace(P1, n))]));
      })());

    const stripped = (s: SpanRecord): SpanRecord => {
      const { events: _e, links: _l, ...rest } = s;
      return rest as SpanRecord;
    };

    it('LR01 omitEventsAndLinks leaves events and links out and the rest as it was', async () => {
      await seed();
      const full = await ctx.subject().querySpans({ projectId: P1, ...window });
      const lean = await ctx.subject().querySpans({ projectId: P1, ...window, omitEventsAndLinks: true });
      expect(full.spans.some((s) => (s.events?.length ?? 0) > 0), 'the seed has events').toBe(true);
      for (const s of lean.spans) {
        expect(s.events).toBeUndefined();
        expect(s.links).toBeUndefined();
      }
      expect(lean.spans.map(stripped)).toEqual(full.spans.map(stripped));
      expect(lean.total).toBe(full.total);
      expect(lean.hasMore).toBe(full.hasMore);
    });

    it('LR02 omitEventsAndLinks keeps paging, sort and filters', async () => {
      await seed();
      const params = { projectId: P1, ...window, limit: 2, offset: 1, sortBy: 'start_time' as const, sortOrder: 'desc' as const };
      const full = await ctx.subject().querySpans(params);
      const lean = await ctx.subject().querySpans({ ...params, omitEventsAndLinks: true });
      expect(lean.spans.map((s) => s.spanId)).toEqual(full.spans.map((s) => s.spanId));
      expect(lean.spans.map((s) => s.spanId)).toEqual(['lean-s4', 'lean-s3']);
      expect(lean.total).toBe(5);
      expect(lean.hasMore).toBe(true);
      const filtered = await ctx.subject().querySpans({ projectId: P1, ...window, attributeFilters: [{ key: 'route', op: 'equals', value: '/a', include_missing: false }], omitEventsAndLinks: true });
      expect(filtered.total).toBe(5);
    });

    it('LR03 omitEventsAndLinks false or absent returns events and links', async () => {
      await seed();
      for (const flag of [undefined, false]) {
        const r = await ctx.subject().querySpans({ projectId: P1, ...window, ...(flag === undefined ? {} : { omitEventsAndLinks: flag }) });
        const s1 = r.spans.find((s) => s.spanId === 'lean-s1');
        expect(s1?.events).toEqual(EVENTS);
        expect(s1?.links).toEqual(LINKS);
      }
    });

    it('LR04 skipTotal returns the page of the counted query with no total', async () => {
      await seed();
      const params = { projectId: P2, ...window, limit: 2, offset: 1 };
      const counted = await ctx.subject().queryTraces(params);
      const skipped = await ctx.subject().queryTraces({ ...params, skipTotal: true });
      expect(skipped.traces).toEqual(counted.traces);
      expect(skipped.total).toBeUndefined();
      expect('total' in skipped && skipped.total !== undefined).toBe(false);
      expect(counted.total).toBe(5);
      expect(skipped.hasMore).toBe(counted.hasMore);
      expect(skipped.limit).toBe(2);
      expect(skipped.offset).toBe(1);
    });

    it('LR05 skipTotal says hasMore exactly at the end of the list', async () => {
      await seed();
      const base = { projectId: P2, ...window, skipTotal: true as const };
      expect((await ctx.subject().queryTraces({ ...base, limit: 5 })).hasMore).toBe(false);
      expect((await ctx.subject().queryTraces({ ...base, limit: 4 })).hasMore).toBe(true);
      const last = await ctx.subject().queryTraces({ ...base, limit: 2, offset: 4 });
      expect(last.traces).toHaveLength(1);
      expect(last.hasMore).toBe(false);
      const past = await ctx.subject().queryTraces({ ...base, limit: 2, offset: 9 });
      expect(past.traces).toEqual([]);
      expect(past.hasMore).toBe(false);
    });

    it('LR06 skipTotal with an operation filter (spans joined) keeps the page', async () => {
      await seed();
      // P1 has spans and their traces: the operation filter reads spans, then joins the traces.
      const params = { projectId: P1, ...window, operation: 'GET /a', limit: 3 };
      const counted = await ctx.subject().queryTraces(params);
      const skipped = await ctx.subject().queryTraces({ ...params, skipTotal: true });
      expect(skipped.traces.map((t) => t.traceId)).toEqual(counted.traces.map((t) => t.traceId));
      expect(skipped.total).toBeUndefined();
      expect(skipped.hasMore).toBe(counted.hasMore);
    });

    it('LR07 skipTotal false or absent still counts', async () => {
      await seed();
      for (const flag of [undefined, false]) {
        const r = await ctx.subject().queryTraces({ projectId: P2, ...window, ...(flag === undefined ? {} : { skipTotal: flag }) });
        expect(r.total).toBe(5);
      }
    });
  });
}
