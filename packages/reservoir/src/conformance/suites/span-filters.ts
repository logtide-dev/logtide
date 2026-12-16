// Span filter conformance (span analytics 1.9): `minDurationMs` and
// `maxDurationMs` are inclusive and AND with every other span filter; the
// range applies to the `time` column (not `startTime`) and both ends are
// inclusive; spans are scoped by project. Every case reads its own projects.

import { describe, expect, it } from 'vitest';
import type { MetadataFilter, SpanQueryParams, SpanRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';

const BASE = Date.UTC(2026, 0, 12, 10, 0, 0);
const DAY = 86_400_000;
const at = (ms: number): Date => new Date(BASE + ms);
const project = (n: number): string => `00000000-0000-4000-8000-0000000f${String(300 + n).padStart(4, '0')}`;

const P1 = project(1);
const P2 = project(2);
const P3 = project(3);

/** The six duration spans sit at BASE + 0..5 s; `time-only` has its `time` one hour later and its start a day before that. */
const RANGE = { from: at(0), to: at(5_000) };
const TIME_ONLY_AT = 3_600_000;

const equals = (key: string, value: string): MetadataFilter => ({ key, op: 'equals', value, include_missing: false });

function span(projectId: string, spanId: string, offsetMs: number, durationMs: number, extra: Partial<SpanRecord> = {}): SpanRecord {
  return {
    time: at(offsetMs),
    spanId,
    traceId: `sf-${spanId}`,
    projectId,
    serviceName: 'api',
    operationName: 'GET /orders',
    startTime: at(offsetMs),
    endTime: at(offsetMs + durationMs),
    durationMs,
    kind: 'SERVER',
    statusCode: 'ERROR',
    attributes: { 'http.route': '/orders' },
    ...extra,
  };
}

const SPANS: SpanRecord[] = [
  span(P1, 'd5', 0, 5),
  span(P1, 'd50', 1_000, 50, { statusCode: 'OK' }),
  span(P1, 'd100a', 2_000, 100, { serviceName: 'worker' }),
  span(P1, 'd100b', 3_000, 100, { kind: 'CLIENT' }),
  span(P1, 'd300', 4_000, 300),
  span(P1, 'd2000', 5_000, 2000, { attributes: { 'http.route': '/users' } }),
  // `time` inside a range around BASE + 1 h, `startTime` a day earlier.
  {
    ...span(P1, 'time-only', TIME_ONLY_AT, 70),
    startTime: at(TIME_ONLY_AT - DAY),
    endTime: at(TIME_ONLY_AT - DAY + 70),
  },
  span(P2, 'p2-100', 2_500, 100),
  // Statuses: two spans are stored without one.
  span(P3, 'st-ok', 0, 10, { statusCode: 'OK' }),
  span(P3, 'st-error', 1_000, 10, { statusCode: 'ERROR' }),
  span(P3, 'st-unset', 2_000, 10, { statusCode: 'UNSET' }),
  span(P3, 'st-none-a', 3_000, 10, { statusCode: undefined }),
  span(P3, 'st-none-b', 4_000, 10, { statusCode: undefined }),
];

const sorted = (ids: string[]): string[] => [...ids].sort();

export function describeSpanFiltersConformance(ctx: ConformanceContext): void {
  describe('span filters', () => {
    let seeded: Promise<void> | null = null;
    const seed = (): Promise<void> => {
      seeded ??= (async () => {
        const result = await ctx.subject().ingestSpans(SPANS.map((s) => structuredClone(s)));
        expect(result.failed).toBe(0);
      })();
      return seeded;
    };

    const ids = async (params: Partial<SpanQueryParams>): Promise<string[]> => {
      await seed();
      const { spans } = await ctx.subject().querySpans({ projectId: P1, ...RANGE, limit: 100, ...params } as SpanQueryParams);
      return sorted(spans.map((s) => s.spanId));
    };

    it('SF01 minDurationMs is inclusive', async () => {
      expect(await ids({ minDurationMs: 100 })).toEqual(sorted(['d100a', 'd100b', 'd300', 'd2000']));
    });

    it('SF02 maxDurationMs is inclusive', async () => {
      expect(await ids({ maxDurationMs: 100 })).toEqual(sorted(['d5', 'd50', 'd100a', 'd100b']));
    });

    it('SF03 min and max together', async () => {
      expect(await ids({ minDurationMs: 50, maxDurationMs: 100 })).toEqual(sorted(['d50', 'd100a', 'd100b']));
    });

    it('SF04 duration filters AND with service, kind, status and an attribute filter', async () => {
      const filters: Partial<SpanQueryParams> = {
        serviceName: 'api',
        kind: 'SERVER',
        statusCode: 'ERROR',
        attributeFilters: [equals('http.route', '/orders')],
      };
      // d5 matches every filter but the duration.
      expect(await ids(filters)).toEqual(sorted(['d5', 'd300']));
      expect(await ids({ ...filters, minDurationMs: 50 })).toEqual(['d300']);
      expect(await ids({ ...filters, minDurationMs: 50, maxDurationMs: 299 })).toEqual([]);
      expect(await ids({ ...filters, maxDurationMs: 5 })).toEqual(['d5']);
    });

    it('SF05 the range applies to time, not to startTime', async () => {
      expect(await ids({ from: at(TIME_ONLY_AT - 60_000), to: at(TIME_ONLY_AT + 60_000) })).toEqual(['time-only']);
      expect(await ids({ from: at(TIME_ONLY_AT - DAY - 60_000), to: at(TIME_ONLY_AT - DAY + 60_000) })).toEqual([]);
    });

    it('SF06 both range ends are inclusive', async () => {
      // d5 sits exactly on `from`, d2000 exactly on `to`.
      expect(await ids({ from: at(0), to: at(5_000), minDurationMs: 0 }))
        .toEqual(sorted(['d5', 'd50', 'd100a', 'd100b', 'd300', 'd2000']));
      expect(await ids({ from: at(1), to: at(4_999) })).toEqual(sorted(['d50', 'd100a', 'd100b', 'd300']));
    });

    it('SF07 project isolation, a project list adds up', async () => {
      expect(await ids({ projectId: P2, minDurationMs: 100 })).toEqual(['p2-100']);
      expect(await ids({ projectId: [P1, P2], minDurationMs: 100 }))
        .toEqual(sorted(['d100a', 'd100b', 'd300', 'd2000', 'p2-100']));
      expect(await ids({ projectId: project(9), minDurationMs: 0 })).toEqual([]);
    });

    it('SF08 querySpans counts and pages with the duration filters', async () => {
      await seed();
      const first = await ctx.subject().querySpans({
        projectId: P1, ...RANGE, minDurationMs: 100, sortBy: 'duration', sortOrder: 'desc', limit: 2,
      });
      expect(first.spans.map((s) => s.spanId)).toEqual(['d2000', 'd300']);
      expect(first.total).toBe(4);
      expect(first.hasMore).toBe(true);
      const second = await ctx.subject().querySpans({
        projectId: P1, ...RANGE, minDurationMs: 100, sortBy: 'duration', sortOrder: 'desc', limit: 2, offset: 2,
      });
      expect(second.spans.map((s) => s.spanId)).toEqual(['d100a', 'd100b']);
      expect(second.total).toBe(4);
      expect(second.hasMore).toBe(false);
    });

    it('SF09 fractional bounds compare with the integer durations', async () => {
      expect(await ids({ minDurationMs: 99.5, maxDurationMs: 100.5 })).toEqual(sorted(['d100a', 'd100b']));
      expect(await ids({ minDurationMs: 100.5 })).toEqual(sorted(['d300', 'd2000']));
    });

    it('SF10 statusCode keeps exactly the statuses asked; a span without a status is UNSET', async () => {
      const unset = ['st-unset', 'st-none-a', 'st-none-b'];
      expect(await ids({ projectId: P3, statusCode: 'OK' })).toEqual(['st-ok']);
      expect(await ids({ projectId: P3, statusCode: 'ERROR' })).toEqual(['st-error']);
      expect(await ids({ projectId: P3, statusCode: 'UNSET' })).toEqual(sorted(unset));
      expect(await ids({ projectId: P3, statusCode: ['OK', 'ERROR'] })).toEqual(sorted(['st-ok', 'st-error']));
      expect(await ids({ projectId: P3, statusCode: ['UNSET', 'OK'] })).toEqual(sorted(['st-ok', ...unset]));
      expect(await ids({ projectId: P3, statusCode: ['OK', 'ERROR', 'UNSET'] })).toEqual(sorted(['st-ok', 'st-error', ...unset]));
      // ANDed with the other filters, not widened by the missing status.
      expect(await ids({ projectId: P3, statusCode: 'UNSET', minDurationMs: 11 })).toEqual([]);
      expect(await ids({ projectId: P1, statusCode: 'UNSET' })).toEqual([]);
    });

    it('SF11 limit 0 counts without returning spans', async () => {
      await seed();
      const r = await ctx.subject().querySpans({ projectId: P3, ...RANGE, limit: 0 });
      expect(r.spans).toEqual([]);
      expect(r.total).toBe(5);
    });

    it('SF12 pages of every sort add up to the whole list, in order', async () => {
      await seed();
      for (const sortBy of ['start_time', 'end_time', 'duration', 'service_name', 'operation_name'] as const) {
        for (const sortOrder of ['asc', 'desc'] as const) {
          const read = (limit: number, offset: number) =>
            ctx.subject().querySpans({ projectId: [P1, P2], ...RANGE, sortBy, sortOrder, limit, offset });
          const whole = (await read(100, 0)).spans.map((s) => s.spanId);
          const paged: string[] = [];
          for (let offset = 0; offset < whole.length; offset += 3) paged.push(...(await read(3, offset)).spans.map((s) => s.spanId));
          expect(whole).toHaveLength(7);
          expect(paged, `${sortBy} ${sortOrder}`).toEqual(whole);
        }
      }
    });
  });
}
