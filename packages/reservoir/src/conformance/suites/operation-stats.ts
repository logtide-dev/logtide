// Operation stats conformance (plan D6, Wave D ruling C1): entry spans
// (default kinds SERVER and CONSUMER; root spans when no span of those kinds
// is in scope and `kinds` was omitted, whatever other kinds are present),
// grouped by service and operation (`kinds: 'all'` selects every span of the
// scope, kindless ones included, with no fallback), `percentile_cont` percentiles within the
// tolerances below, ordered by count desc, service, operation.

import { describe, expect, it } from 'vitest';
import { SPAN_KINDS } from '@logtide/shared';
import type { OperationStat, OperationStatsParams, SpanRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';
import { expectBetween, expectMs } from '../harness.js';
import { minutes, PROJECT_A, PROJECT_B, WINDOW } from '../corpus.js';

const names = (rows: OperationStat[]): string[] => rows.map((r) => `${r.service}/${r.operation}`);

function stats(ctx: ConformanceContext, params: Partial<OperationStatsParams> = {}): Promise<OperationStat[]> {
  return ctx.subject().getOperationStats({ projectId: PROJECT_A, ...WINDOW, ...params });
}

function row(rows: OperationStat[], name: string): OperationStat {
  const found = rows.find((r) => `${r.service}/${r.operation}` === name);
  expect(found, `row ${name}`).toBeDefined();
  return found!;
}

function expectOrderedPercentiles(rows: OperationStat[]): void {
  for (const r of rows) {
    expect(r.p50Ms <= r.p95Ms && r.p95Ms <= r.p99Ms, `${r.service}/${r.operation} p50 <= p95 <= p99`).toBe(true);
  }
}

export function describeOperationStatsConformance(ctx: ConformanceContext): void {
  describe('operation stats', () => {
    it('O01 default entry spans with counts, errors, averages and percentiles', async () => {
      const rows = await stats(ctx);
      expect(names(rows)).toEqual(['api/GET /users', 'api/POST /orders', 'worker/process job']);
      const get = row(rows, 'api/GET /users');
      expect([get.count, get.errorCount]).toEqual([100, 5]);
      expectMs(get.avgMs, 50.5, 0.01, 'GET /users avgMs');
      expectMs(get.p50Ms, 50.5, 1.5, 'GET /users p50Ms');
      expectMs(get.p95Ms, 95.05, 1.5, 'GET /users p95Ms');
      expectMs(get.p99Ms, 99.01, 1.5, 'GET /users p99Ms');
      const post = row(rows, 'api/POST /orders');
      expect([post.count, post.errorCount]).toEqual([10, 2]);
      expectMs(post.avgMs, 550, 0.01, 'POST /orders avgMs');
      expectBetween(post.p50Ms, 500, 600, 'POST /orders p50Ms');
      expectBetween(post.p95Ms, 900, 1000, 'POST /orders p95Ms');
      expectBetween(post.p99Ms, 900, 1000, 'POST /orders p99Ms');
      const job = row(rows, 'worker/process job');
      expect([job.count, job.errorCount]).toEqual([4, 1]);
      expectMs(job.avgMs, 25, 0.01, 'process job avgMs');
      expectBetween(job.p50Ms, 20, 30, 'process job p50Ms');
      expectOrderedPercentiles(rows);
    });

    it('O02 explicit kinds', async () => {
      const rows = await stats(ctx, { kinds: ['CLIENT'] });
      expect(names(rows)).toEqual(['api/SELECT orders']);
      expect([rows[0].count, rows[0].errorCount]).toEqual([10, 0]);
      expectMs(rows[0].avgMs, 27.5, 0.01, 'SELECT orders avgMs');
      expectOrderedPercentiles(rows);
    });

    it('O03 a service without entry spans falls back to its root spans', async () => {
      const rows = await stats(ctx, { service: 'frontend' });
      expect(names(rows)).toEqual(['frontend/page load']);
      expect([rows[0].count, rows[0].errorCount]).toEqual([3, 0]);
      expectMs(rows[0].avgMs, 24016.67, 0.01, 'page load avgMs');
      expectOrderedPercentiles(rows);
    });

    it('O04 explicit kinds never fall back', async () => {
      expect(await stats(ctx, { service: 'frontend', kinds: ['SERVER'] })).toEqual([]);
    });

    it('O05 a service with entry spans ignores its internal root', async () => {
      const rows = await stats(ctx, { service: 'worker' });
      expect(names(rows)).toEqual(['worker/process job']);
    });

    it('O06 a limit keeps the busiest operations', async () => {
      expect(names(await stats(ctx, { limit: 2 }))).toEqual(['api/GET /users', 'api/POST /orders']);
    });

    it('O07 another project only sees its own spans', async () => {
      const rows = await stats(ctx, { projectId: PROJECT_B });
      expect(names(rows)).toEqual(['api/GET /users']);
      expect(rows[0].count).toBe(1);
      expectMs(rows[0].avgMs, 5000, 0.01, 'project B avgMs');
    });

    it('O08 a scope whose spans only have non-entry kinds falls back to its root spans', async () => {
      // Only LOOP (INTERNAL, root, 45 ms) starts in this window; the CONSUMER jobs start a second later.
      const rows = await stats(ctx, { service: 'worker', from: minutes(40), to: new Date(minutes(40).getTime() + 500) });
      expect(names(rows)).toEqual(['worker/job loop']);
      expect([rows[0].count, rows[0].errorCount]).toEqual([1, 0]);
      expectMs(rows[0].avgMs, 45, 0.01, 'job loop avgMs');
      expectOrderedPercentiles(rows);
    });

    it('O09 operationExact matches the whole operation name, not a prefix or a pattern', async () => {
      const rows = await stats(ctx, { service: 'api', operationExact: 'GET /users' });
      expect(names(rows)).toEqual(['api/GET /users']);
      expect(rows[0].count).toBe(100);
      expect(await stats(ctx, { operationExact: 'GET /user' })).toEqual([]);
      expect(await stats(ctx, { operationExact: 'GET /user%' })).toEqual([]);
      expect(await stats(ctx, { operationExact: 'GET' })).toEqual([]);
    });

    it('O10 operationExact finds a CLIENT operation when kinds covers every kind', async () => {
      expect(await stats(ctx, { service: 'api', operationExact: 'SELECT orders' })).toEqual([]);
      const rows = await stats(ctx, { service: 'api', operationExact: 'SELECT orders', kinds: ['CLIENT'] });
      expect(names(rows)).toEqual(['api/SELECT orders']);
      expect(rows[0].count).toBe(10);
      const all = await stats(ctx, { service: 'api', operationExact: 'SELECT orders', kinds: [...SPAN_KINDS] });
      expect(names(all)).toEqual(['api/SELECT orders']);
      expect(all[0].count).toBe(10);
    });

    it('O11 operationExact keeps the entry selection of the scope, so a missing operation does not fall back to root spans', async () => {
      // worker has entry spans (CONSUMER) and an INTERNAL root "job loop": the root must stay hidden.
      expect(await stats(ctx, { service: 'worker', operationExact: 'job loop' })).toEqual([]);
      // frontend has no entry spans, so its roots answer, filtered by operation.
      expect(names(await stats(ctx, { service: 'frontend', operationExact: 'page load' }))).toEqual(['frontend/page load']);
      expect(await stats(ctx, { service: 'frontend', operationExact: 'render' })).toEqual([]);
    });

    it('O12 operationExact is scoped to the project', async () => {
      const rows = await stats(ctx, { projectId: PROJECT_B, operationExact: 'GET /users' });
      expect(rows.map((r) => r.count)).toEqual([1]);
    });

    it('O13 kinds "all" selects every span of the scope, spans without a kind included', async () => {
      // Own project: a SERVER root, a child without a kind (senders that omit it) and a CLIENT child.
      const p = '00000000-0000-4000-8000-0000000e0013';
      const base = Date.UTC(2026, 0, 9, 9, 0, 0);
      const span = (spanId: string, operationName: string, durationMs: number, extra: Partial<SpanRecord> = {}): SpanRecord => ({
        time: new Date(base), spanId, traceId: 'o13', projectId: p, serviceName: 'api', operationName,
        startTime: new Date(base), endTime: new Date(base + durationMs), durationMs, statusCode: 'OK', ...extra,
      });
      const result = await ctx.subject().ingestSpans([
        span('o13-root', 'GET /a', 40, { kind: 'SERVER' }),
        span('o13-cache', 'cache get', 4, { parentSpanId: 'o13-root', statusCode: 'ERROR' }),
        span('o13-db', 'SELECT x', 20, { parentSpanId: 'o13-root', kind: 'CLIENT' }),
      ]);
      expect(result.failed).toBe(0);
      const window = { projectId: p, from: new Date(base - 1000), to: new Date(base + 1000) };

      const all = await stats(ctx, { ...window, kinds: 'all' });
      expect(names(all).sort()).toEqual(['api/GET /a', 'api/SELECT x', 'api/cache get']);
      const cache = row(all, 'api/cache get');
      expect([cache.count, cache.errorCount]).toEqual([1, 1]);
      expectMs(cache.avgMs, 4, 0.01, 'cache get avgMs');

      // Every named kind still leaves the kindless span out; the default keeps the entry spans.
      expect(names(await stats(ctx, { ...window, kinds: [...SPAN_KINDS] })).sort()).toEqual(['api/GET /a', 'api/SELECT x']);
      expect(names(await stats(ctx, window))).toEqual(['api/GET /a']);

      // With an exact operation, and no fallback to root spans when nothing matches.
      expect(names(await stats(ctx, { ...window, kinds: 'all', operationExact: 'cache get' }))).toEqual(['api/cache get']);
      expect(await stats(ctx, { ...window, kinds: 'all', operationExact: 'missing' })).toEqual([]);
    });
  });
}
