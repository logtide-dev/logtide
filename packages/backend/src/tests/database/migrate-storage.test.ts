import { afterEach, describe, expect, it, vi } from 'vitest';

const created: Array<{ engine: string; options: Record<string, unknown> }> = [];
const closed = vi.fn(async () => undefined);

vi.mock('@logtide/reservoir', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@logtide/reservoir')>()),
  Reservoir: class {
    constructor(engine: string, _config: unknown, options: Record<string, unknown>) {
      created.push({ engine, options });
    }
    initialize = async () => undefined;
    close = closed;
  },
}));

vi.mock('pg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pg')>();
  class Pool {
    query = async () => ({ rows: [] });
    end = async () => undefined;
  }
  return { ...actual, default: { ...actual.default, Pool } };
});

describe('migrate-storage', () => {
  const argv = process.argv;
  afterEach(() => {
    process.argv = argv;
    vi.restoreAllMocks();
  });

  // Its span batches read the whole project, page after page: the limit meant
  // for dashboard queries must not stop an export.
  it.each([['timescale', 'clickhouse'], ['clickhouse', 'timescale']])('reads %s to %s without the analytics time limit', async (from, to) => {
    vi.resetModules();
    created.length = 0;
    closed.mockClear();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    process.argv = ['node', 'migrate-storage.ts', '--from', from, '--to', to, '--dry-run'];
    await import('../../scripts/migrate-storage.js');
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(2));
    expect(created.map((c) => c.engine)).toEqual([from, to]);
    for (const c of created) expect(c.options.analyticsTimeoutMs).toBe(0);
    // projects.id is a uuid: with the default text type TimescaleDB refuses every span of the batch.
    expect(created.find((c) => c.engine === 'timescale')!.options.projectIdType).toBe('uuid');
  });
});
