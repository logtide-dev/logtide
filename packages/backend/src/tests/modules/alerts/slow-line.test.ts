import { describe, it, expect } from 'vitest';
import { SlowLine, type Turn } from '../../../modules/alerts/slow-line.js';

/** Everybody comes at once; a turn takes `ms`. Returns the order they were served in. */
async function served(line: SlowLine, turns: Array<[name: string, rank: number, ms: number]>): Promise<Array<[string, Turn]>> {
  const order: Array<[string, Turn]> = [];
  await Promise.all(
    turns.map(([name, rank, ms]) =>
      line.run(
        () => rank,
        async (turn) => {
          order.push([name, turn]);
          if (ms > 0) await new Promise((r) => setTimeout(r, ms));
        }
      )
    )
  );
  return order;
}

describe('the line of slow rules', () => {
  it('rules that worked lately and are quick again all pass before those that never work', async () => {
    const never: Array<[string, number, number]> = [1, 2, 3].map((n) => [`never ${n}`, 0, 5]);
    const lately: Array<[string, number, number]> = [1, 2, 3, 4, 5].map((n) => [`lately ${n}`, 100, 0]);
    expect((await served(new SlowLine(1), [...never, ...lately])).map(([name]) => name)).toEqual([
      'never 1', 'lately 1', 'lately 2', 'lately 3', 'lately 4', 'lately 5', 'never 2', 'never 3',
    ]);
  });

  it('who worked last goes first, but only for its share of the time', async () => {
    const order = await served(new SlowLine(1, 5), [
      ['first', 0, 1], ['never 1', 0, 1], ['never 2', 0, 1], ['yesterday', 100, 10], ['today', 200, 10], ['long ago', 50, 10],
    ]);
    expect(order).toEqual([
      ['first', 'recent'], ['today', 'recent'], ['never 1', 'oldest'], ['yesterday', 'recent'], ['never 2', 'oldest'], ['long ago', 'recent'],
    ]);
  });

  it('what joins while somebody waits counts at once', async () => {
    const line = new SlowLine(1);
    const order: string[] = [];
    let end!: () => void;
    let rank = 0;
    const holding = line.run(() => 0, () => new Promise<void>((resolve) => (end = resolve)));
    const others = line.run(() => 50, async () => void order.push('other'));
    const joined = line.run(() => rank, async () => void order.push('joined'));
    rank = 100;
    end();
    await Promise.all([holding, others, joined]);
    expect(order).toEqual(['joined', 'other']);
  });

  it('gives the place on after an error', async () => {
    const line = new SlowLine(1);
    await expect(line.run(() => 0, async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await line.run(() => 0, async () => 'next')).toBe('next');
  });
});
