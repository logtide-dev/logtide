import { describe, it, expect } from 'vitest';
import { SlowLine } from '../../../modules/alerts/slow-line.js';

/** Everybody comes at once; a turn takes `ms`. Returns the order they were served in. */
async function served(line: SlowLine, turns: Array<[name: string, workedAt: number, ms: number]>): Promise<string[]> {
  const order: string[] = [];
  await Promise.all(
    turns.map(([name, workedAt, ms]) =>
      line.run(workedAt, async () => {
        order.push(name);
        if (ms > 0) await new Promise((r) => setTimeout(r, ms));
      })
    )
  );
  return order;
}

describe('the line of slow rules', () => {
  it('rules that worked lately and are quick again all pass before those that never work', async () => {
    const never: Array<[string, number, number]> = [1, 2, 3].map((n) => [`never ${n}`, 0, 5]);
    const lately: Array<[string, number, number]> = [1, 2, 3, 4, 5].map((n) => [`lately ${n}`, 100, 0]);
    expect(await served(new SlowLine(1), [...never, ...lately])).toEqual([
      'never 1', 'lately 1', 'lately 2', 'lately 3', 'lately 4', 'lately 5', 'never 2', 'never 3',
    ]);
  });

  it('who worked last goes first, but only for its share of the time', async () => {
    const line = new SlowLine(1, 5);
    const order = await served(line, [
      ['first', 0, 1], ['never 1', 0, 1], ['never 2', 0, 1], ['yesterday', 100, 10], ['today', 200, 10], ['long ago', 50, 10],
    ]);
    expect(order).toEqual(['first', 'today', 'never 1', 'yesterday', 'never 2', 'long ago']);
  });

  it('gives the place on after an error', async () => {
    const line = new SlowLine(1);
    await expect(line.run(0, async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await line.run(0, async () => 'next')).toBe('next');
  });
});
