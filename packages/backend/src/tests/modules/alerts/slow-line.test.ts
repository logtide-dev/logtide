import { describe, it, expect } from 'vitest';
import { SlowLine } from '../../../modules/alerts/slow-line.js';

describe('the line of slow rules', () => {
  it('every second place goes to who worked last, the others in the order they came', async () => {
    const line = new SlowLine(1);
    const order: string[] = [];
    const turn = (name: string, workedAt: number) =>
      line.run(workedAt, async () => {
        order.push(name);
        await new Promise((r) => setTimeout(r, 1));
      });
    await Promise.all([
      turn('first', 0), turn('never 1', 0), turn('never 2', 0), turn('never 3', 0), turn('today', 200), turn('yesterday', 100),
    ]);
    expect(order).toEqual(['first', 'today', 'never 1', 'yesterday', 'never 2', 'never 3']);
  });

  it('gives the place on after an error', async () => {
    const line = new SlowLine(1);
    await expect(line.run(0, async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await line.run(0, async () => 'next')).toBe('next');
  });
});
