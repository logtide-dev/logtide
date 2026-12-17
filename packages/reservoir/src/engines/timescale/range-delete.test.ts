import { describe, expect, it } from 'vitest';
import { deleteTimeRange, splitRange, type RangeDeleteOps } from './range-delete.js';

const limitError = () => new Error('tuple decompression limit exceeded by operation');

/** Rows at the given times behind a limit on the rows of one statement. */
function table(times: number[], limit: number) {
  let rows = [...times];
  const calls: { rows: number; lifted: boolean }[] = [];
  const within = (from: Date, to: Date) => rows.filter((t) => t >= from.getTime() && t <= to.getTime());
  const ops: RangeDeleteOps = {
    run: async (from, to, lifted) => {
      const hit = within(from, to);
      if (hit.length > limit && !lifted) throw limitError();
      calls.push({ rows: hit.length, lifted });
      rows = rows.filter((t) => !hit.includes(t));
      return hit.length;
    },
    extent: async (from, to) => {
      const hit = within(from, to);
      return hit.length ? { rows: hit.length, first: new Date(Math.min(...hit)), last: new Date(Math.max(...hit)) } : null;
    },
  };
  return { ops, calls, left: () => rows };
}

describe('deleteTimeRange', () => {
  it('runs one statement over the range as given while the limit allows it', async () => {
    const t = table([1_000, 2_000], 10);
    expect(await deleteTimeRange(t.ops, new Date(0), new Date(5_000))).toBe(2);
    expect(t.calls).toHaveLength(1);
  });

  it('cuts the range until every statement fits, and leaves the rows outside of it', async () => {
    const times = Array.from({ length: 1_000 }, (_, i) => 1_000_000 + i * 1_000);
    const t = table([...times, 9_999_999_999], 60);
    expect(await deleteTimeRange(t.ops, new Date(0), new Date(5_000_000_000))).toBe(1_000);
    expect(t.left()).toEqual([9_999_999_999]);
    expect(t.calls.every((c) => c.rows <= 60 && !c.lifted)).toBe(true);
  });

  it('lifts the limit for more rows in one second than it allows', async () => {
    const t = table(Array(50).fill(7_000), 10);
    expect(await deleteTimeRange(t.ops, new Date(0), new Date(1e12))).toBe(50);
    expect(t.calls).toEqual([{ rows: 50, lifted: true }]);
  });

  it('passes on any other error', async () => {
    const ops: RangeDeleteOps = { run: async () => { throw new Error('connection lost'); }, extent: async () => null };
    await expect(deleteTimeRange(ops, new Date(0), new Date(1))).rejects.toThrow('connection lost');
  });
});

describe('splitRange', () => {
  it('shares the ends of the pieces and covers the whole range', () => {
    const pieces = splitRange(new Date(0), new Date(10_001), 3);
    expect(pieces).toHaveLength(3);
    expect(pieces[0][0].getTime()).toBe(0);
    expect(pieces[2][1].getTime()).toBe(10_001);
    expect(pieces[1][0]).toEqual(pieces[0][1]);
    expect(pieces[2][0]).toEqual(pieces[1][1]);
  });
});
