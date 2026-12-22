import { afterEach, describe, expect, it, vi } from 'vitest';
import { findRefused, isWriteFailed, MAX_ROW_CHECKS, RefusedRows, ROW_CHECKS_MS } from './ingest-outcome.js';

const result = (over: object) => ({ ingested: 0, failed: 0, durationMs: 1, ...over });

describe('isWriteFailed', () => {
  it.each([
    ['all stored', { ingested: 3 }, false],
    ['nothing stored and no word on the rows', { failed: 3 }, true],
    ['some stored and no word on which', { ingested: 1, failed: 2 }, true],
    ['only refused rows are missing', { ingested: 2, failed: 1, unstored: [{ index: 0, refused: true }] }, false],
    ['every row is refused', { failed: 1, unstored: [{ index: 0, refused: true }] }, false],
    ['some stored, the others failed', { ingested: 2, failed: 1, unstored: [{ index: 0, refused: false }] }, false],
    ['nothing stored, and not only for refused rows', { failed: 2, unstored: [{ index: 0, refused: true }, { index: 1, refused: false }] }, true],
    ['nothing stored, and the search for the refused rows stopped', { failed: 2, unstored: [{ index: 0, refused: true }, { index: 1, refused: false, reason: 'unsearched' }] }, false],
  ])('%s', (_name, over, expected) => {
    expect(isWriteFailed(result(over))).toBe(expected);
  });
});

describe('findRefused', () => {
  const run = async (count: number, bad: number[], limit = Infinity) => {
    const accepted: number[] = [];
    const isBad = new Set(bad);
    let checks = 0;
    const unstored = await findRefused(count, async (start, end) => {
      checks++;
      for (let i = start; i < end; i++) if (isBad.has(i)) return false;
      if (end - start > limit) return false;
      for (let i = start; i < end; i++) accepted.push(i);
      return true;
    });
    const of = (refused: boolean) => unstored.filter((r) => r.refused === refused).map((r) => r.index).sort((a, b) => a - b);
    return { refused: of(true), unsearched: of(false), accepted, checks };
  };
  const all = (n: number) => Array.from({ length: n }, (_, i) => i);
  const spread = (n: number, of: number) => all(n).map((i) => i * Math.floor(of / n));

  it('finds the refused rows and accepts each of the others once', async () => {
    const { refused, unsearched, accepted, checks } = await run(1000, [0, 500, 501, 999]);
    expect([refused, unsearched]).toEqual([[0, 500, 501, 999], []]);
    expect(accepted.sort((a, b) => a - b)).toEqual(all(1000).filter((i) => !refused.includes(i)));
    expect(checks).toBeLessThan(60);
  });

  it('a single row is refused without another check', async () => {
    expect(await run(1, [0])).toMatchObject({ refused: [0], checks: 0 });
  });

  it('finds 80 refused rows spread over 8,192', async () => {
    const { refused, accepted, checks } = await run(8192, spread(80, 8192));
    expect(refused).toHaveLength(80);
    expect(accepted).toHaveLength(8112);
    expect(checks).toBeLessThan(MAX_ROW_CHECKS);
  });

  it.each([
    ['side by side', 8192, Array.from({ length: 600 }, (_, i) => i + 300), 7400],
    ['spread', 8192, spread(500, 8192), 1500],
    ['all of them', 8192, all(8192), 0],
  ])('stops at the limit and keeps what is known: refused rows %s', async (_name, count, bad, atLeast) => {
    const { refused, unsearched, accepted, checks } = await run(count, bad);
    expect(checks).toBeLessThanOrEqual(MAX_ROW_CHECKS + 1);
    expect(unsearched.length).toBeGreaterThan(0);
    expect(accepted.length).toBeGreaterThanOrEqual(atLeast);
    expect(refused.every((i) => bad.includes(i))).toBe(true);
    expect([...refused, ...unsearched, ...accepted].sort((a, b) => a - b)).toEqual(all(count));
  });

  it('refuses no row when only the size of the batch is the trouble', async () => {
    expect(await run(1000, [], 100)).toMatchObject({ refused: [], unsearched: [] });
  });

  it('takes the suspects apart: the others go in with one check, each suspect with one', async () => {
    let checks = 0;
    const accepted: Array<[number, number]> = [];
    const found = await findRefused(8192, async (start, end) => {
      checks++;
      if (end > 8110 && !(end - start === 1 && start === 8191)) return false;
      accepted.push([start, end]);
      return true;
    }, { suspectsFrom: 8110 });
    expect(checks).toBe(84);
    expect(accepted).toEqual([[8191, 8192], [0, 8110]].reverse());
    expect(found).toHaveLength(81);
    expect(found.every((row) => row.refused)).toBe(true);
  });

  describe('when time runs out', () => {
    afterEach(() => vi.useRealTimers());

    /** A database that takes `ms` per check, and refuses the rows in `bad`. */
    const slow = (ms: number, bad: number[], onRefused?: (i: number) => void, suspectsFrom?: number) => {
      vi.useFakeTimers({ now: 0 });
      return findRefused(8192, async (start, end) => {
        vi.setSystemTime(Date.now() + ms);
        return !bad.some((b) => b >= start && b < end);
      }, { onRefused, suspectsFrom });
    };

    it('rejects, and reports no row as refused or unsearched', async () => {
      await expect(slow(100, spread(80, 8192))).rejects.toMatchObject({ code: 'row_search_timeout' });
    });

    it.each([20, 100, 250])('has found at least one row by then, with %i ms per check', async (ms) => {
      const found: number[] = [];
      await expect(slow(ms, spread(80, 8192), (i) => found.push(i))).rejects.toMatchObject({ code: 'row_search_timeout' });
      expect(found.length).toBeGreaterThan(0);
      expect(found.every((i) => spread(80, 8192).includes(i))).toBe(true);
    });

    it('ends after some tries when the rows found are left out of the next', async () => {
      let bad = spread(80, 8192);
      let tries = 0;
      for (; tries < 100; tries++) {
        const found: number[] = [];
        const done = await slow(100, bad, (i) => found.push(i)).then(() => true, () => false);
        if (done) break;
        bad = bad.filter((i) => !found.includes(i));
      }
      expect(tries).toBeLessThan(80);
    });

    it('a last row that is known is no reason to run out of it', async () => {
      const { index } = (await slow(ROW_CHECKS_MS - 1, [8191], undefined, 8191))[0];
      expect(index).toBe(8191);
    });
  });

  it('stops at the first error that is not about a row', async () => {
    let checks = 0;
    await expect(findRefused(8, async () => { checks++; throw new Error('connection lost'); })).rejects.toThrow('connection lost');
    expect(checks).toBe(1);
  });
});

describe('RefusedRows', () => {
  it('knows a row again by its content, not by the time and id the server gave it', () => {
    const rows = new RefusedRows();
    const row = { id: 'a', time: new Date(1), message: 'm', metadata: { a: 1 } };
    expect(rows.has(row)).toBe(false);
    rows.add(row);
    expect(rows.has({ ...row, id: 'b', time: new Date(2) })).toBe(true);
    expect(rows.has({ ...row, metadata: { a: 2 } })).toBe(false);
  });
});
