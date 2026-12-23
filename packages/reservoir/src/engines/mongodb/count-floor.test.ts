// The count of a regex search that runs out of time is a floor, marked as one.

import { describe, expect, it } from 'vitest';
import { parseLogQuery } from '@logtide/shared';
import { compileLogSearch } from '../../core/log-search.js';
import { MongoDBEngine } from './mongodb-engine.js';

const timeLimit = () => Object.assign(new Error('operation exceeded time limit'), { code: 50, codeName: 'MaxTimeMSExpired' });

function regexSearch() {
  const parsed = parseLogQuery('~("boom")');
  if (!parsed.ok) throw new Error('bad query');
  return compileLogSearch(parsed.query).expression;
}

const RANGE = { projectId: 'p1', from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-01-02T00:00:00Z') };

/** A logs collection whose count fails with `count`, and whose matches end after `matches` or fail there with `cursor`. */
function engineWith({ count, matches = 0, cursor }: { count: number | Error; matches?: number; cursor?: Error }) {
  const engine = new MongoDBEngine({ host: 'h', port: 1, database: 'd', username: '', password: '' }, { skipInitialize: true });
  const closed = { cursor: false };
  const col = {
    countDocuments: async () => {
      if (count instanceof Error) throw count;
      return count;
    },
    aggregate: () => ({
      async *[Symbol.asyncIterator]() {
        for (let i = 0; i < matches; i++) yield { n: 1 };
        if (cursor) throw cursor;
      },
      close: async () => { closed.cursor = true; },
    }),
  };
  (engine as unknown as { logsCol: () => unknown }).logsCol = () => col;
  return { engine, closed };
}

describe('MongoDB countEstimate with a regex', () => {
  const params = { ...RANGE, expression: regexSearch() };

  it('is the exact count when it ends in time', async () => {
    const { engine } = engineWith({ count: 7 });
    const result = await engine.countEstimate(params);
    expect(result.count).toBe(7);
    expect(result.accuracy).toBeUndefined();
  });

  it('is a lower bound, marked, when the count stops early: the matches received until then', async () => {
    const { engine, closed } = engineWith({ count: timeLimit(), matches: 2_500, cursor: timeLimit() });
    expect(await engine.countEstimate(params)).toMatchObject({ count: 2_500, accuracy: 'lowerBound' });
    expect(closed.cursor).toBe(true);
  });

  it('is exact when the second read gets to the end', async () => {
    const { engine } = engineWith({ count: timeLimit(), matches: 12 });
    const result = await engine.countEstimate(params);
    expect(result.count).toBe(12);
    expect(result.accuracy).toBeUndefined();
  });

  it('never turns another error into a number', async () => {
    await expect(engineWith({ count: new Error('not primary') }).engine.countEstimate(params)).rejects.toThrow('not primary');
    await expect(engineWith({ count: timeLimit(), matches: 3, cursor: new Error('connection lost') }).engine.countEstimate(params))
      .rejects.toThrow('connection lost');
  });

  it('the exact count still fails rather than answering a part', async () => {
    const { engine } = engineWith({ count: timeLimit() });
    await expect(engine.count(params)).rejects.toMatchObject({ name: 'QueryTimeoutError' });
  });
});
