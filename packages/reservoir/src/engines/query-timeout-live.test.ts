// A real time limit on every engine: the span analytics helpers must reject
// with QueryTimeoutError when the server stops a query, and on ClickHouse also
// when the HTTP client gives up before the server answers. Skipped when the
// engine is not running, unless RESERVOIR_CONFORMANCE_REQUIRED is set.

import { describe, expect, it } from 'vitest';
import { isConformanceRequired, probeConformanceTarget, resolveConformanceTarget } from '../conformance/targets.js';
import { QueryTimeoutError } from '../core/errors.js';
import type { EngineType, StorageConfig } from '../core/types.js';
import { ClickHouseEngine } from './clickhouse/clickhouse-engine.js';
import { MongoDBEngine } from './mongodb/mongodb-engine.js';
import { TimescaleEngine } from './timescale/timescale-engine.js';

/** Minutes of work on one thread, stopped at the limit. */
const CLICKHOUSE_SCAN = 'SELECT sum(cityHash64(number, toString(number))) AS s FROM numbers(100000000000)';

async function target(engine: EngineType, skip: () => void): Promise<StorageConfig> {
  const resolved = resolveConformanceTarget(engine);
  try {
    await probeConformanceTarget(resolved);
  } catch (err) {
    if (isConformanceRequired()) throw err;
    skip();
  }
  return resolved.config;
}

async function timeoutOf(run: () => Promise<unknown>): Promise<{ err: unknown; ms: number }> {
  const start = Date.now();
  const err = await run().then(() => new Error('the query finished'), (e: unknown) => e);
  return { err, ms: Date.now() - start };
}

function expectTimeout({ err, ms }: { err: unknown; ms: number }, limitMs: number, withinMs: number): void {
  expect(err).toBeInstanceOf(QueryTimeoutError);
  expect((err as QueryTimeoutError).timeoutMs).toBe(limitMs);
  expect(ms).toBeLessThan(withinMs);
}

describe('real query timeouts', () => {
  it('timescale: statement_timeout, and the pooled client is usable again', async ({ skip }) => {
    const config = await target('timescale', skip);
    const engine = new TimescaleEngine({ ...config, poolSize: 1 }, { skipInitialize: true, analyticsTimeoutMs: 200 });
    await engine.connect();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const timed = (sql: string) => (engine as any).runTimed(sql, []);
      expectTimeout(await timeoutOf(() => timed('SELECT pg_sleep(20)')), 200, 10_000);
      expect((await timed('SELECT 1 AS ok')).rows).toEqual([{ ok: 1 }]);
    } finally {
      await engine.disconnect();
    }
  }, 30_000);

  it.each([
    ['the client timeout is far above the limit', 60_000, 1000],
    ['both are equal, as with the defaults', 1000, 1000],
    ['the client timeout is below the limit', 500, 2000],
  ])('clickhouse: max_execution_time when %s', async (_label, connectionTimeoutMs, analyticsTimeoutMs) => {
    const resolved = resolveConformanceTarget('clickhouse');
    const engine = new ClickHouseEngine({ ...resolved.config, database: 'default', connectionTimeoutMs }, { skipInitialize: true, analyticsTimeoutMs });
    let available = true;
    await probeConformanceTarget(resolved).catch((err) => {
      if (isConformanceRequired()) throw err;
      available = false;
    });
    if (!available) return;
    await engine.connect();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await timeoutOf(() => (engine as any).runNativeTimed({ query: CLICKHOUSE_SCAN, parameters: [{}] }, 'timeout-test'));
      expectTimeout(result, analyticsTimeoutMs, 15_000);
      // The server stopped the query: the client did not give up first.
      expect((result.err as Error).cause).toMatchObject({ type: 'TIMEOUT_EXCEEDED' });
    } finally {
      await engine.disconnect();
    }
  }, 30_000);

  it.each([
    ['the client timeout is below the limit', 500, 2000],
    ['both are equal, as with the defaults', 1000, 1000],
  ])('clickhouse log analytics reads: the server stops them when %s', async (_label, connectionTimeoutMs, analyticsTimeoutMs) => {
    const resolved = resolveConformanceTarget('clickhouse');
    const engine = new ClickHouseEngine({ ...resolved.config, database: 'default', connectionTimeoutMs }, { skipInitialize: true, analyticsTimeoutMs });
    let available = true;
    await probeConformanceTarget(resolved).catch((err) => {
      if (isConformanceRequired()) throw err;
      available = false;
    });
    if (!available) return;
    await engine.connect();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await timeoutOf(() => (engine as any).runAnalyticsRows({ query: CLICKHOUSE_SCAN, parameters: [{}] }, 'timeout-test'));
      expect(result.ms).toBeLessThan(15_000);
      // The server's own timeout (which the backend maps to 503), not the HTTP client's.
      expect(result.err).toMatchObject({ type: 'TIMEOUT_EXCEEDED' });
    } finally {
      await engine.disconnect();
    }
  }, 30_000);

  it('mongodb: maxTimeMS', async ({ skip }) => {
    const config = await target('mongodb', skip);
    const engine = new MongoDBEngine({ ...config, database: 'admin' }, { skipInitialize: true, analyticsTimeoutMs: 200 });
    await engine.connect();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internals = engine as any;
      const numbers = { $range: [0, 100_000] };
      const pipeline = [
        { $documents: [{ a: numbers }] },
        { $unwind: '$a' },
        { $set: { b: numbers } },
        { $unwind: '$b' },
        { $group: { _id: null, n: { $sum: 1 } } },
      ];
      expectTimeout(
        await timeoutOf(() => internals.runTimed(() => internals.getDb().aggregate(pipeline, internals.timedOpts()).toArray())), 200, 10_000,
      );
    } finally {
      await engine.disconnect();
    }
  }, 30_000);
});
