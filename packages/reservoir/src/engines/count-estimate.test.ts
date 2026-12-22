// The total next to a page of results never fails the page, never holds it for
// long and says when it is not exact. A user regex always has a time limit.

import { describe, expect, it, vi } from 'vitest';
import { logQueryRegexes, parseLogQuery } from '@logtide/shared';
import { compileLogSearch } from '../core/log-search.js';
import { ClickHouseEngine } from './clickhouse/clickhouse-engine.js';
import { TimescaleEngine } from './timescale/timescale-engine.js';

const CONFIG = { host: 'h', port: 1, database: 'd', username: '', password: '' };
const RANGE = { projectId: 'p1', from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-01-02T00:00:00Z') };

function search(q: string) {
  const parsed = parseLogQuery(q);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return { ...RANGE, ...compileLogSearch(parsed.query) };
}

/** A pool whose EXPLAIN answers `rows` and whose COUNT fails with `count` or returns it. */
function timescale({ rows = 3, count = 7 as number | Error, analyticsTimeoutMs = undefined as number | undefined }) {
  const sent: { sql: string; params?: unknown[] }[] = [];
  const query = async (sql: string, params?: unknown[]) => {
    sent.push({ sql, params });
    if (sql.includes('EXPLAIN')) return { rows: [{ 'QUERY PLAN': [{ Plan: { 'Plan Rows': rows } }] }] };
    if (sql.includes('COUNT(*)')) {
      if (count instanceof Error) throw count;
      return { rows: [{ count: String(count) }] };
    }
    return { rows: [] };
  };
  const pool = { query, connect: async () => ({ query, release: vi.fn() }) };
  const engine = new TimescaleEngine(CONFIG, { pool: pool as never, skipInitialize: true, analyticsTimeoutMs });
  const limits = () => sent.filter((s) => s.sql.includes('statement_timeout')).map((s) => String(s.params?.[0]));
  return { engine, limits };
}

const cancelled = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });

describe('TimescaleDB countEstimate', () => {
  it.each(['timeout', '~("boom")'])('gives an exact count of %j a short time, then marks the planner estimate', async (q) => {
    const { engine, limits } = timescale({ rows: 120, count: cancelled() });
    await engine.connect();
    expect(await engine.countEstimate(search(q))).toMatchObject({ count: 120, accuracy: 'estimate' });
    expect(limits().at(-1)).toBe('2000');
  });

  it('marks the estimate of a large result', async () => {
    const { engine } = timescale({ rows: 1_000_000 });
    await engine.connect();
    expect(await engine.countEstimate(search('timeout'))).toMatchObject({ count: 1_000_000, accuracy: 'estimate' });
  });

  it('leaves an exact count unmarked, and count() fails rather than answering a part', async () => {
    const exact = timescale({});
    await exact.engine.connect();
    expect((await exact.engine.countEstimate(search('timeout'))).accuracy).toBeUndefined();
    const slow = timescale({ count: cancelled() });
    await slow.engine.connect();
    await expect(slow.engine.count(search('~("boom")'))).rejects.toMatchObject({ name: 'QueryTimeoutError' });
  });

  it('keeps a limit on a user regex when the limit of the deployment is off', async () => {
    const { engine, limits } = timescale({ analyticsTimeoutMs: 0 });
    await engine.connect();
    await engine.count(search('~("boom")'));
    expect(limits()).toEqual(['30000']);
  });
});

/** A client that records the settings of each query and fails them with `error`, or counts 5. */
function clickhouse(error?: Error, analyticsTimeoutMs?: number) {
  const settings: (Record<string, unknown> | undefined)[] = [];
  const client = {
    query: async (args: { clickhouse_settings?: Record<string, unknown> }) => {
      settings.push(args.clickhouse_settings);
      if (error) throw error;
      return { json: async () => [{ count: '5' }] };
    },
  };
  const engine = new ClickHouseEngine(CONFIG, { client: client as never, analyticsTimeoutMs });
  return { engine, settings };
}

describe('ClickHouse countEstimate', () => {
  const exceeded = () => Object.assign(new Error('Timeout exceeded'), { code: '159', type: 'TIMEOUT_EXCEEDED' });

  it.each(['timeout', '~("boom")'])('says nothing was counted when the count of %j runs out of time', async (q) => {
    const { engine } = clickhouse(exceeded());
    await engine.connect();
    expect(await engine.countEstimate(search(q))).toMatchObject({ count: 0, accuracy: 'lowerBound' });
    await expect(engine.count(search(q))).rejects.toThrow();
  });

  it('does not hide another error', async () => {
    const { engine } = clickhouse(new Error('broken'));
    await engine.connect();
    await expect(engine.countEstimate(search('timeout'))).rejects.toThrow('broken');
  });

  it('keeps a limit on a user regex when the limit of the deployment is off', async () => {
    const { engine, settings } = clickhouse(undefined, 0);
    await engine.connect();
    await engine.count(search('~("boom")'));
    await engine.count(search('timeout'));
    expect(settings[0]).toEqual({ max_execution_time: 30 });
    expect(settings[1]).toBeUndefined();
  });
});

describe('ClickHouse without Hyperscan', () => {
  it.each([
    ['446', 'FUNCTION_NOT_ALLOWED'],
    ['48', 'NOT_IMPLEMENTED'],
  ])('refuses the pattern as before (code %s)', async (code, type) => {
    const { engine } = clickhouse(Object.assign(new Error('no hyperscan'), { code, type }));
    await engine.connect();
    await expect(engine.count(search('~("error.{0,50}timeout")'))).rejects.toMatchObject({
      name: 'RegexNotSupportedError',
      message: expect.stringMatching(/ClickHouse/),
    });
    // A pattern that never needed it keeps the error it got.
    await expect(engine.count(search('~("boom")'))).rejects.toThrow('no hyperscan');
  });

  it('lifts the size guard of Hyperscan only for a query that uses it', async () => {
    const { engine, settings } = clickhouse();
    await engine.connect();
    await engine.count(search('~("error.{0,50}timeout")'));
    await engine.count(search('~("boom")'));
    expect(settings[0]).toEqual({ max_execution_time: 30, reject_expensive_hyperscan_regexps: 0 });
    expect(settings[1]).toEqual({ max_execution_time: 30 });
  });
});

describe('asking ClickHouse before a save', () => {
  const regexes = (q: string) => {
    const parsed = parseLogQuery(q);
    if (!parsed.ok) throw new Error(parsed.error.message);
    return logQueryRegexes(parsed.query).map((c) => c.regex);
  };
  const ask = async (q: string, error?: Error) => {
    const { engine, settings } = clickhouse(error);
    await engine.connect();
    return { problem: await engine.regexProblem(regexes(q)), asked: settings.length };
  };

  it('asks only about a pattern that goes to Hyperscan', async () => {
    expect(await ask('~("boom") ~("error.*timeout")')).toEqual({ problem: null, asked: 0 });
    expect(await ask('~("error.{0,50}timeout")')).toEqual({ problem: null, asked: 1 });
  });

  it.each(['36', '427', '446', '48'])('refuses what the server refuses (code %s)', async (code) => {
    const result = await ask('~("error.{0,50}timeout")', Object.assign(new Error('no'), { code }));
    expect(result.problem).toMatch(/ClickHouse/);
  });

  it('cannot say when the server cannot be asked', async () => {
    const unreachable = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    await expect(ask('~("error.{0,50}timeout")', unreachable)).rejects.toThrow('ECONNREFUSED');
  });
});
