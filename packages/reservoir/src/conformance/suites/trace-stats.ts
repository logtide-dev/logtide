// getTraceStats conformance (span analytics 1.9): totals over every trace
// matching the trace filters of queryTraces (trace count, error count, span
// sum, average and largest duration), zeros when none matches, scoped by
// project. Every case reads its own projects.

import { describe, expect, it } from 'vitest';
import type { MetadataFilter, SpanRecord, TraceRecord, TraceStatsParams, TraceStatsResult } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';

const BASE = Date.UTC(2026, 0, 13, 10, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);
const project = (n: number): string => `00000000-0000-4000-8000-0000000f${String(800 + n).padStart(4, '0')}`;

const P1 = project(1);
const P2 = project(2);
const ORG = '00000000-0000-4000-8000-0000000f0f08';
const OTHER_ORG = '00000000-0000-4000-8000-0000000f0f09';
const RANGE = { from: at(0), to: at(600_000) };

function trace(
  projectId: string, traceId: string, offsetMs: number, serviceName: string, operation: string, durationMs: number, spanCount: number, error: boolean,
): TraceRecord {
  return {
    traceId,
    organizationId: ORG,
    projectId,
    serviceName,
    rootServiceName: serviceName,
    rootOperationName: operation,
    startTime: at(offsetMs),
    endTime: at(offsetMs + durationMs),
    durationMs,
    spanCount,
    error,
  };
}

const TRACES: TraceRecord[] = [
  // t1 starts exactly on `from`, t4 exactly on `to`.
  trace(P1, 'tt-1', 0, 'api', 'GET /users', 100, 3, false),
  trace(P1, 'tt-2', 60_000, 'api', 'GET /users', 300, 5, true),
  trace(P1, 'tt-3', 120_000, 'worker', 'job run', 2000, 10, true),
  trace(P1, 'tt-4', 600_000, 'web', 'GET /users', 10, 1, false),
  trace(P2, 'tt-5', 60_000, 'api', 'GET /users', 50, 2, true),
];

const DB_SPAN: SpanRecord = {
  time: at(60_010),
  spanId: 'tt-2-db',
  traceId: 'tt-2',
  projectId: P1,
  organizationId: ORG,
  serviceName: 'api',
  operationName: 'db.query',
  startTime: at(60_010),
  endTime: at(60_020),
  durationMs: 10,
  kind: 'CLIENT',
  statusCode: 'OK',
  attributes: { 'db.system': 'pg' },
};

const equals = (key: string, value: string): MetadataFilter => ({ key, op: 'equals', value, include_missing: false });
const ZEROS: TraceStatsResult = { total: 0, errorCount: 0, spanCount: 0, avgDurationMs: 0, maxDurationMs: 0 };
const T2: TraceStatsResult = { total: 1, errorCount: 1, spanCount: 5, avgDurationMs: 300, maxDurationMs: 300 };

export function describeTraceStatsConformance(ctx: ConformanceContext): void {
  describe('trace stats', () => {
    let seeded: Promise<void> | null = null;
    const stats = async (params: Partial<TraceStatsParams> = {}): Promise<TraceStatsResult> => {
      seeded ??= (async () => {
        await ctx.subject().upsertTraces(structuredClone(TRACES));
        const result = await ctx.subject().ingestSpans([structuredClone(DB_SPAN)]);
        expect(result.failed).toBe(0);
      })();
      await seeded;
      return ctx.subject().getTraceStats({ projectId: P1, ...RANGE, ...params });
    };

    it('TT01 totals over every trace of the range, both ends inclusive', async () => {
      expect(await stats()).toEqual({ total: 4, errorCount: 2, spanCount: 19, avgDurationMs: 602.5, maxDurationMs: 2000 });
      expect(await stats({ from: at(1), to: at(599_999) }))
        .toEqual({ total: 2, errorCount: 2, spanCount: 15, avgDurationMs: 1150, maxDurationMs: 2000 });
    });

    it('TT02 every trace filter applies', async () => {
      expect(await stats({ error: false })).toEqual({ total: 2, errorCount: 0, spanCount: 4, avgDurationMs: 55, maxDurationMs: 100 });
      expect(await stats({ error: true })).toEqual({ total: 2, errorCount: 2, spanCount: 15, avgDurationMs: 1150, maxDurationMs: 2000 });
      expect(await stats({ rootServiceName: 'api' })).toEqual({ total: 2, errorCount: 1, spanCount: 8, avgDurationMs: 200, maxDurationMs: 300 });
      expect((await stats({ operationExact: 'GET /users' })).total).toBe(3);
      expect(await stats({ operation: 'db.query' })).toEqual(T2);
      expect(await stats({ attributeFilters: [equals('db.system', 'pg')] })).toEqual(T2);
      expect((await stats({ minDurationMs: 100 })).total).toBe(3);
      expect((await stats({ maxDurationMs: 100 })).total).toBe(2);
      expect((await stats({ serviceName: 'worker' })).total).toBe(1);
      expect((await stats({ serviceName: ['worker', 'web'] })).total).toBe(2);
      expect((await stats({ organizationId: ORG })).total).toBe(4);
      expect(await stats({ organizationId: OTHER_ORG })).toEqual(ZEROS);
    });

    it('TT03 filters AND', async () => {
      expect(await stats({ rootServiceName: 'api', error: true, minDurationMs: 200, operationExact: 'GET /users', operation: 'db.query' })).toEqual(T2);
      expect(await stats({ operation: 'db.query', error: false })).toEqual(ZEROS);
    });

    it('TT04 no trace gives zeros', async () => {
      expect(await stats({ from: at(-7_200_000), to: at(-3_600_000) })).toEqual(ZEROS);
      expect(await stats({ operation: 'missing' })).toEqual(ZEROS);
    });

    it('TT05 project isolation, a project list adds up', async () => {
      expect(await stats({ projectId: P2 })).toEqual({ total: 1, errorCount: 1, spanCount: 2, avgDurationMs: 50, maxDurationMs: 50 });
      expect(await stats({ projectId: [P1, P2] })).toEqual({ total: 5, errorCount: 3, spanCount: 21, avgDurationMs: 492, maxDurationMs: 2000 });
      expect(await stats({ projectId: project(99) })).toEqual(ZEROS);
    });
  });
}
