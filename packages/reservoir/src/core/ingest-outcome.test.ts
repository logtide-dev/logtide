import { describe, expect, it } from 'vitest';
import { findRefused, isWriteFailed, MAX_ROW_CHECKS } from './ingest-outcome.js';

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
  ])('%s', (_name, over, expected) => {
    expect(isWriteFailed(result(over))).toBe(expected);
  });
});

describe('findRefused', () => {
  const run = async (count: number, bad: number[]) => {
    const accepted: number[] = [];
    let checks = 0;
    const refused = await findRefused(count, async (start, end) => {
      checks++;
      if (bad.some((b) => b >= start && b < end)) return false;
      for (let i = start; i < end; i++) accepted.push(i);
      return true;
    });
    return { refused, accepted, checks };
  };

  it('finds the refused rows and accepts each of the others once, in order', async () => {
    const { refused, accepted, checks } = await run(1000, [0, 500, 501, 999]);
    expect(refused).toEqual([0, 500, 501, 999]);
    expect(accepted).toEqual(Array.from({ length: 1000 }, (_, i) => i).filter((i) => !refused.includes(i)));
    expect(checks).toBeLessThan(80);
  });

  it('gives up on a batch that needs too many checks', async () => {
    await expect(run(MAX_ROW_CHECKS, Array.from({ length: MAX_ROW_CHECKS }, (_, i) => i))).rejects.toThrow(/too many rows/i);
  });

  it('copes with a whole batch of 512 refused rows', async () => {
    expect((await run(512, Array.from({ length: 512 }, (_, i) => i))).refused).toHaveLength(512);
  });

  it('stops at the first error that is not about a row', async () => {
    let checks = 0;
    await expect(findRefused(8, async () => { checks++; throw new Error('connection lost'); })).rejects.toThrow('connection lost');
    expect(checks).toBe(1);
  });
});
