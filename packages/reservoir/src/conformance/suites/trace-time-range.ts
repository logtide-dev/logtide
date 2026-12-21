// Trace time range conformance: a trace belongs to a range by its merged start
// time (both ends inclusive), wherever its partial summaries fall. The cases
// put partial rows of one trace on both sides of a range edge, of an hour, of
// a day and of a month, let a late batch move the start earlier, and read the
// list, its total, the stats, the volume and the facets of each range, which
// must always agree. Every case writes under its own project.

import { describe, expect, it } from 'vitest';
import type { TraceQueryParams, TraceRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// 23:00 on the last day of a month: one hour later the hour, the day and the month change.
const BASE = Date.UTC(2026, 0, 31, 23, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);
const project = (n: number): string => `00000000-0000-4000-8000-0000000e${String(7000 + n).padStart(4, '0')}`;
const ORG = '00000000-0000-4000-8000-0000000e7fff';

function partial(projectId: string, traceId: string, from: number, to: number, spanCount = 1, extra: Partial<TraceRecord> = {}): TraceRecord {
  return {
    traceId,
    organizationId: ORG,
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

type Filters = Partial<Omit<TraceQueryParams, 'from' | 'to' | 'projectId'>>;

export function describeTraceTimeRangeConformance(ctx: ConformanceContext): void {
  // On ClickHouse these tests take 5 to 10 s each in CI, close to the default limit.
  describe('trace time ranges', { timeout: 30_000 }, () => {
    /** One call per partial: every summary is a separate write, as from separate ingest requests. */
    const write = async (...partials: TraceRecord[]): Promise<void> => {
      for (const p of partials) await ctx.subject().upsertTraces([p]);
    };

    /** The trace ids of the range, after checking that every range read agrees on them. */
    const ids = async (projectId: string, from: number, to: number, filters: Filters = {}): Promise<string[]> => {
      const range = { projectId, from: at(from), to: at(to) };
      const { sortBy: _sortBy, sortOrder: _sortOrder, limit: _limit, offset: _offset, ...scope } = filters;
      const list = await ctx.subject().queryTraces({ ...range, limit: 100, ...filters });
      const stats = await ctx.subject().getTraceStats({ ...range, ...scope });
      const volume = await ctx.subject().getTraceVolume({ ...range, ...scope, bucketSeconds: 86_400 });
      const { error: _error, ...statusScope } = scope;
      const { status } = await ctx.subject().getTraceFacets({ ...range, ...statusScope });
      expect(stats.total).toBe(list.total);
      expect(volume.reduce((sum, b) => sum + b.total, 0)).toBe(list.total);
      if (scope.error === undefined) expect(status.error + status.ok).toBe(list.total);
      return list.traces.map((t) => t.traceId);
    };

    it('TR01 partials on both sides of the range start: in by the merged start only', async () => {
      const p = project(1);
      await write(partial(p, 'tr01', -10 * MINUTE, -9 * MINUTE), partial(p, 'tr01', 10 * MINUTE, 11 * MINUTE));
      expect(await ids(p, 0, HOUR)).toEqual([]);
      expect(await ids(p, -HOUR, 0)).toEqual(['tr01']);
    });

    it('TR02 partials on both sides of the range end: the whole trace counts', async () => {
      const p = project(2);
      await write(
        partial(p, 'tr02', 50 * MINUTE, 51 * MINUTE, 2),
        partial(p, 'tr02', 70 * MINUTE, 80 * MINUTE, 3, { error: true, rootServiceName: 'web', rootOperationName: 'GET /late' }),
      );
      const range = { projectId: p, from: at(0), to: at(55 * MINUTE) };
      const { traces } = await ctx.subject().queryTraces(range);
      expect(traces).toHaveLength(1);
      expect(traces[0]).toMatchObject({
        traceId: 'tr02', startTime: at(50 * MINUTE), endTime: at(80 * MINUTE), durationMs: 30 * MINUTE, spanCount: 5,
        error: true, rootServiceName: 'web', rootOperationName: 'GET /late',
      });
      expect(await ctx.subject().getTraceStats(range)).toEqual({
        total: 1, errorCount: 1, spanCount: 5, avgDurationMs: 30 * MINUTE, maxDurationMs: 30 * MINUTE,
      });
      expect(await ctx.subject().getTraceFacets(range)).toEqual({
        status: { error: 1, ok: 0 }, services: [{ value: 'web', count: 1 }], operations: [{ value: 'GET /late', count: 1 }],
      });
      expect(await ids(p, 60 * MINUTE, 90 * MINUTE)).toEqual([]);
    });

    it('TR03 a late batch that starts earlier moves the trace to the earlier range', async () => {
      const p = project(3);
      await write(partial(p, 'tr03', 2 * HOUR, 2 * HOUR + SECOND), partial(p, 'tr03-other', 2 * HOUR, 2 * HOUR + SECOND));
      expect(await ids(p, 2 * HOUR, 3 * HOUR)).toEqual(['tr03', 'tr03-other']);
      await write(partial(p, 'tr03', -30 * HOUR, -30 * HOUR + SECOND));
      expect(await ids(p, 2 * HOUR, 3 * HOUR)).toEqual(['tr03-other']);
      expect(await ids(p, -31 * HOUR, -29 * HOUR)).toEqual(['tr03']);
      expect(await ids(p, -2 * DAY, 2 * DAY)).toEqual(['tr03', 'tr03-other'].reverse());
    });

    it('TR04 a trace longer than a day is in the range of its start only', async () => {
      const p = project(4);
      await write(
        partial(p, 'tr04', 25 * HOUR, 26 * HOUR, 2),
        partial(p, 'tr04', 0, HOUR, 1, { rootServiceName: 'batch', rootOperationName: 'nightly' }),
        partial(p, 'tr04', 60 * HOUR, 61 * HOUR, 4, { error: true }),
      );
      expect(await ids(p, 0, HOUR)).toEqual(['tr04']);
      expect(await ids(p, DAY, 2 * DAY)).toEqual([]);
      expect(await ids(p, 59 * HOUR, 62 * HOUR)).toEqual([]);
      const range = { projectId: p, from: at(-HOUR), to: at(4 * DAY) };
      expect(await ctx.subject().getTraceVolume({ ...range, bucketSeconds: 3600 })).toEqual([{ time: at(0), total: 1, errors: 1 }]);
      const { traces } = await ctx.subject().queryTraces(range);
      expect(traces.map((t) => [t.durationMs, t.spanCount, t.error, t.rootOperationName])).toEqual([[61 * HOUR, 7, true, 'nightly']]);
      // One summary that covers days is the same trace as several.
      await write(partial(p, 'tr04-one', 30 * MINUTE, 3 * DAY));
      expect(await ids(p, 0, HOUR)).toEqual(['tr04-one', 'tr04']);
      expect(await ids(p, DAY, 2 * DAY)).toEqual([]);
    });

    it('TR05 both ends of the range are inclusive on the merged start, to the millisecond', async () => {
      const p = project(5);
      await write(
        partial(p, 'tr05', HOUR + 5, HOUR + 10), partial(p, 'tr05', HOUR - 1, HOUR + 1),
      );
      expect(await ids(p, HOUR - 1, HOUR - 1)).toEqual(['tr05']);
      expect(await ids(p, 0, HOUR - 1)).toEqual(['tr05']);
      expect(await ids(p, HOUR - 1, 2 * HOUR)).toEqual(['tr05']);
      expect(await ids(p, HOUR, 2 * HOUR)).toEqual([]);
      expect(await ids(p, 0, HOUR - 2)).toEqual([]);
    });

    it('TR06 filters read the merged values, whichever partial carries them', async () => {
      const p = project(6);
      await write(
        partial(p, 'tr06-split', 59 * MINUTE, 59 * MINUTE + 100, 1),
        partial(p, 'tr06-split', 61 * MINUTE, 61 * MINUTE + 100, 1, { error: true, rootServiceName: 'web', rootOperationName: 'GET /' }),
        partial(p, 'tr06-whole', 58 * MINUTE, 58 * MINUTE + 100, 1, { rootServiceName: 'web', rootOperationName: 'GET /' }),
      );
      const all = [0, HOUR] as const;
      expect(await ids(p, ...all, { minDurationMs: 2 * MINUTE })).toEqual(['tr06-split']);
      expect(await ids(p, ...all, { maxDurationMs: 2 * MINUTE })).toEqual(['tr06-whole']);
      expect(await ids(p, ...all, { error: true })).toEqual(['tr06-split']);
      expect(await ids(p, ...all, { error: false })).toEqual(['tr06-whole']);
      expect(await ids(p, ...all, { rootServiceName: 'web' })).toEqual(['tr06-split', 'tr06-whole']);
      expect(await ids(p, ...all, { rootServiceName: 'api' })).toEqual([]);
      expect(await ids(p, ...all, { operationExact: 'GET /' })).toEqual(['tr06-split', 'tr06-whole']);
      expect(await ids(p, ...all, { organizationId: ORG })).toEqual(['tr06-split', 'tr06-whole']);
      // Each facet leaves out its own filter only.
      const facets = await ctx.subject().getTraceFacets({ projectId: p, from: at(0), to: at(HOUR), error: true, operationExact: 'GET /' });
      expect(facets).toEqual({
        status: { error: 1, ok: 1 }, services: [{ value: 'web', count: 1 }], operations: [{ value: 'GET /', count: 1 }],
      });
    });

    it('TR07 span matches keep or drop the whole trace', async () => {
      const p = project(7);
      await write(partial(p, 'tr07', 59 * MINUTE, 59 * MINUTE + 100), partial(p, 'tr07', 61 * MINUTE, 61 * MINUTE + 100), partial(p, 'tr07-b', 0, 10));
      const span = (spanId: string, offset: number, operationName: string, attributes: Record<string, unknown>) => ({
        time: at(offset), startTime: at(offset), endTime: at(offset + 10), durationMs: 10, spanId, traceId: 'tr07', projectId: p,
        organizationId: ORG, serviceName: 'api', operationName, attributes,
      });
      const result = await ctx.subject().ingestSpans([
        span('a', 59 * MINUTE, 'db.query', { 'db.system': 'pg' }), span('b', 61 * MINUTE, 'db.late', { 'db.system': 'redis' }),
      ]);
      expect(result.failed).toBe(0);
      expect(await ids(p, 0, HOUR, { operation: 'db.query' })).toEqual(['tr07']);
      expect(await ids(p, 0, HOUR, { operation: 'db.late' })).toEqual([]);
      expect(await ids(p, 0, 2 * HOUR, { operation: 'db.late' })).toEqual(['tr07']);
      expect(await ids(p, 0, HOUR, { attributeFilters: [{ key: 'db.system', op: 'equals', value: 'pg', include_missing: false }] })).toEqual(['tr07']);
    });

    it('TR08 order, ties, paging and totals mix traces of one and of several partials', async () => {
      const p = project(8);
      // e and c tie on the start; b and d run over the hour; a and c do not.
      await write(
        partial(p, 'tr08-e', 30 * MINUTE, 31 * MINUTE), partial(p, 'tr08-c', 30 * MINUTE, 30 * MINUTE + 1),
        partial(p, 'tr08-b', 65 * MINUTE, 70 * MINUTE), partial(p, 'tr08-b', 40 * MINUTE, 41 * MINUTE),
        partial(p, 'tr08-d', 20 * MINUTE, 21 * MINUTE), partial(p, 'tr08-d', 3 * HOUR, 4 * HOUR), partial(p, 'tr08-e', 90 * MINUTE, 91 * MINUTE),
        partial(p, 'tr08-a', 50 * MINUTE, 50 * MINUTE + 2),
        partial(p, 'tr08-out', -MINUTE, 0), partial(p, 'tr08-out', 45 * MINUTE, 46 * MINUTE),
      );
      const newest = ['tr08-a', 'tr08-b', 'tr08-c', 'tr08-e', 'tr08-d'];
      expect(await ids(p, 0, HOUR)).toEqual(newest);
      expect(await ids(p, 0, HOUR, { sortBy: 'duration', sortOrder: 'desc' })).toEqual(['tr08-d', 'tr08-e', 'tr08-b', 'tr08-a', 'tr08-c']);
      const paged: string[] = [];
      for (let offset = 0; offset < 6; offset += 2) {
        const page = await ctx.subject().queryTraces({ projectId: p, from: at(0), to: at(HOUR), limit: 2, offset });
        expect(page.total).toBe(5);
        expect(page.hasMore).toBe(offset < 4);
        paged.push(...page.traces.map((t) => t.traceId));
      }
      expect(paged).toEqual(newest);
    });

    it('TR09 the same trace id in two projects stays two traces', async () => {
      const [p, q] = [project(9), project(10)];
      await write(partial(p, 'tr09', 0, 10), partial(q, 'tr09', 2 * HOUR, 2 * HOUR + 10, 5));
      expect(await ids(p, 0, HOUR)).toEqual(['tr09']);
      expect(await ids(q, 0, HOUR)).toEqual([]);
      expect(await ids(q, 2 * HOUR, 3 * HOUR)).toEqual(['tr09']);
      const both = await ctx.subject().getTraceStats({ projectId: [p, q], from: at(0), to: at(3 * HOUR) });
      expect(both).toMatchObject({ total: 2, spanCount: 6 });
    });

    it('TR10 a trace over several hours keeps growing between reads', async () => {
      const p = project(11);
      for (let i = 0; i < 4; i++) {
        await write(partial(p, 'tr10', i * HOUR, i * HOUR + MINUTE, 1));
        const { traces, total } = await ctx.subject().queryTraces({ projectId: p, from: at(0), to: at(HOUR - 1) });
        expect([total, traces[0].spanCount, traces[0].durationMs]).toEqual([1, i + 1, i * HOUR + MINUTE]);
        // The key lookup and the list give the same summary.
        expect(await ctx.subject().getTraceById('tr10', p)).toEqual(traces[0]);
      }
      expect(await ids(p, HOUR, 5 * HOUR)).toEqual([]);
    });

    it('TR11 several partials of one trace in one call, in different hours', async () => {
      const p = project(12);
      await ctx.subject().upsertTraces([
        partial(p, 'tr11', 2 * HOUR, 2 * HOUR + 10, 1), partial(p, 'tr11', 0, 10, 2), partial(p, 'tr11', DAY, DAY + 10, 3),
      ]);
      expect(await ids(p, 0, HOUR)).toEqual(['tr11']);
      expect(await ids(p, 2 * HOUR, 2 * DAY)).toEqual([]);
      expect(await ctx.subject().getTraceStats({ projectId: p, from: at(0), to: at(HOUR) })).toMatchObject({ total: 1, spanCount: 6 });
    });
  });
}
