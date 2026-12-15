import { describe, it, expect, vi } from 'vitest';
import { ClickHouseEngine } from './clickhouse-engine.js';
import { ANALYTICS_TIMEOUT_MS } from '../../core/constants.js';
import { QueryTimeoutError } from '../../core/errors.js';

const scope = { projectId: 'p1', from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-01-02T00:00:00Z') };

function engineWith(options: { analyticsTimeoutMs?: number } = {}) {
  const queries: Record<string, unknown>[] = [];
  const fakeClient = {
    command: vi.fn(async () => ({})),
    query: vi.fn(async (args: Record<string, unknown>) => {
      queries.push(args);
      return { json: async () => [] };
    }),
    insert: vi.fn(async () => ({})),
    ping: vi.fn(async () => ({ success: true })),
    close: vi.fn(),
  };
  const engine = new ClickHouseEngine(
    { host: 'x', port: 0, database: 'x', username: 'x', password: 'x' },
    { client: fakeClient as never, skipInitialize: true, ...options },
  );
  return { engine, queries };
}

async function runAnalytics(engine: ClickHouseEngine): Promise<void> {
  await engine.count(scope);
  await engine.histogram({ ...scope, bucketSeconds: 3600 });
  await engine.facets({ ...scope, fields: [{ builtin: 'level' }] });
  await engine.discoverMetadataKeys(scope);
}

describe('ClickHouse analytics time limit', () => {
  it('count, histogram, facets and key discovery carry max_execution_time by default', async () => {
    const { engine, queries } = engineWith();
    await runAnalytics(engine);
    // Count and histogram read whole minutes and the edges as separate queries.
    expect(queries.length).toBeGreaterThanOrEqual(4);
    for (const q of queries) {
      expect(q.clickhouse_settings).toEqual({ max_execution_time: ANALYTICS_TIMEOUT_MS / 1000 });
    }
  });

  it('the limit is configurable in whole seconds, rounded up', async () => {
    const { engine, queries } = engineWith({ analyticsTimeoutMs: 1500 });
    await runAnalytics(engine);
    for (const q of queries) expect(q.clickhouse_settings).toEqual({ max_execution_time: 2 });
  });

  it('0 disables the limit', async () => {
    const { engine, queries } = engineWith({ analyticsTimeoutMs: 0 });
    await runAnalytics(engine);
    for (const q of queries) expect(q.clickhouse_settings).toBeUndefined();
  });
});

describe('ClickHouseEngine.runNativeTimed', () => {
  const native = { query: 'SELECT 1', parameters: [{ p: 1 }] };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const timed = (engine: ClickHouseEngine) => (engine as any).runNativeTimed(native, 'span-test');

  it('passes max_execution_time 30 by default', async () => {
    const { engine, queries } = engineWith();
    await timed(engine);
    expect(queries).toHaveLength(1);
    expect(queries[0].clickhouse_settings).toEqual({ max_execution_time: 30 });
    expect(queries[0].query_params).toEqual({ p: 1 });
  });

  it('rounds 1500 ms up to 2 s', async () => {
    const { engine, queries } = engineWith({ analyticsTimeoutMs: 1500 });
    await timed(engine);
    expect(queries[0].clickhouse_settings).toEqual({ max_execution_time: 2 });
  });

  it('0 leaves the setting out', async () => {
    const { engine, queries } = engineWith({ analyticsTimeoutMs: 0 });
    await timed(engine);
    expect(queries[0].clickhouse_settings).toBeUndefined();
  });

  it('maps TIMEOUT_EXCEEDED to QueryTimeoutError', async () => {
    const { engine } = engineWith();
    const chErr = Object.assign(new Error('Timeout exceeded'), { code: '159', type: 'TIMEOUT_EXCEEDED' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (engine as any).client.query = vi.fn(async () => { throw chErr; });
    const err = await timed(engine).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QueryTimeoutError);
    expect((err as QueryTimeoutError).timeoutMs).toBe(ANALYTICS_TIMEOUT_MS);
  });

  it('other errors propagate unchanged', async () => {
    const { engine } = engineWith();
    const other = new Error('syntax');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (engine as any).client.query = vi.fn(async () => { throw other; });
    await expect(timed(engine)).rejects.toBe(other);
  });
});
