import { describe, it, expect, afterEach, vi } from 'vitest';
import { parseLogRegex, type LogRegex } from '@logtide/shared';
import { grokPool, GrokPool } from '../../../modules/log-pipeline/grok-pool.js';
import { liveTailPool, matchInPostgres, matchLiveValues } from '../../../modules/streaming/live-tail-regex.js';

const regex = (source: string, ignoreCase = false): LogRegex => {
  const parsed = parseLogRegex(source, ignoreCase);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.regex;
};
const SLOW = regex('^(\\w+\\s?)*$');
const SLOW_VALUE = 'the quick brown fox jumps over the lazy dog and runs away!';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('regexes of live tail', () => {
  it('Postgres gives the same answers as the threads', async () => {
    const values = ['User 12 failed', 'user x', '', 'a\nUSER 7', 'caffè', 'path\\to', "it's $1"];
    for (const r of [regex('user [0-9]+', true), regex('^$'), regex('\\bto$'), regex('.*'), regex("'s \\$1")]) {
      const threads = await matchLiveValues('org', r, values, liveTailPool, async () => null);
      expect(await matchInPostgres('org', r, values)).toEqual(threads);
    }
  });

  it('answers for every value of a regex that V8 cannot finish', async () => {
    const pool = new GrokPool({ size: 1, valueBudgetMs: 50 });
    try {
      const values = ['only words', SLOW_VALUE, 'words again', 'no, sorry'];
      expect(await matchLiveValues('org', SLOW, values, pool, matchInPostgres)).toEqual([true, false, true, false]);
    } finally {
      await pool.close();
    }
  });

  it('a NUL character in one log does not spoil the answers for the others', async () => {
    expect(await matchInPostgres('org', regex('^fine'), ['fine', 'with\0nul', 'fine\0too'])).toEqual([true, false, true]);
  });

  it('has no answer for a value of millions of characters, and answers for the others', async () => {
    const values = ['one', 'x'.repeat(4_000_001), 'y'.repeat(3_000_000), 'z'.repeat(3_000_000), 'two'];
    expect(await matchLiveValues('org', regex('^[a-z]'), values, liveTailPool, async () => null)).toEqual([
      true, undefined, true, true, true,
    ]);
  });

  it('a slow regex of a reader does not make a pipeline wait', async () => {
    const parse = () => grokPool.run({ organizationId: 'a', source: 'id=(?<id>\\d+)', values: ['id=1'], budgetMs: 1000 });
    await parse();
    // Every thread of live tail busy, and more waiting.
    const evil = { source: '(a|aa)+$', values: ['a'.repeat(60) + 'b'], budgetMs: 1000 };
    const readers = ['a', 'b', 'c', 'd', 'e', 'f'].map((organizationId) => liveTailPool.run({ organizationId, ...evil }));
    const parsed = await parse();
    expect(parsed.outcome).toBe('ok');
    expect(parsed.waitedMs).toBeLessThan(50);
    await Promise.all(readers);
  });
});
