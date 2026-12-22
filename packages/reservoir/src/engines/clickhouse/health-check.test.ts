// The status of healthCheck follows how long ClickHouse took, without a server or a real clock.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClickHouseEngine } from './clickhouse-engine.js';

/** An engine whose query takes `ms` on a clock that only it moves. */
function engineTaking(ms: number): ClickHouseEngine {
  const engine = new ClickHouseEngine({ host: 'x', port: 1, database: 'x', username: 'x', password: 'x' }, { skipInitialize: true });
  let now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  (engine as unknown as { runQuery: () => Promise<unknown> }).runQuery = async () => {
    now += ms;
  };
  return engine;
}

describe('ClickHouse healthCheck', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    [0, 'healthy'],
    [49, 'healthy'],
    [50, 'degraded'],
    [199, 'degraded'],
    [200, 'unhealthy'],
  ])('an answer after %i ms is %s', async (ms, status) => {
    expect(await engineTaking(ms).healthCheck()).toMatchObject({ status, connected: true, responseTimeMs: ms });
  });
});
