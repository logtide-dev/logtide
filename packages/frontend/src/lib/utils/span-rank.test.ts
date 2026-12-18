import { describe, it, expect } from 'vitest';
import { MIN_RANK_SAMPLES, percentileRank, rankPercent, rankLabel, rankWindow } from './span-rank';

describe('percentileRank', () => {
  it('is the share below plus half the ties', () => {
    expect(percentileRank({ below: 0, equal: 1, total: 10 })).toBe(0.05);
    expect(percentileRank({ below: 9, equal: 1, total: 10 })).toBe(0.95);
    expect(percentileRank({ below: 0, equal: 10, total: 10 })).toBe(0.5);
  });

  it('needs at least ten samples', () => {
    expect(MIN_RANK_SAMPLES).toBe(10);
    expect(percentileRank({ below: 0, equal: 1, total: 9 })).toBeNull();
    expect(percentileRank({ below: 0, equal: 0, total: 0 })).toBeNull();
  });

  it('is null for garbage counts', () => {
    expect(percentileRank({ below: NaN, equal: 1, total: 50 })).toBeNull();
    expect(percentileRank({ below: -1, equal: 1, total: 50 })).toBeNull();
    expect(percentileRank({ below: 40, equal: 20, total: 50 })).toBeNull();
  });
});

describe('rankPercent', () => {
  it('is clamped to 1..99', () => {
    expect(rankPercent(0)).toBe(1);
    expect(rankPercent(0.004)).toBe(1);
    expect(rankPercent(1)).toBe(99);
    expect(rankPercent(0.999)).toBe(99);
  });

  it('keeps whole percents exact despite float noise', () => {
    expect(rankPercent(0.29)).toBe(29);
    expect(rankPercent(0.57)).toBe(57);
    expect(rankPercent(0.5)).toBe(50);
  });
});

describe('rankLabel', () => {
  it('words the rank with an en-US sample size', () => {
    expect(rankLabel({ below: 1100, equal: 20, total: 1240 })).toEqual({ text: 'p89 of 1,240 in the last hour', slow: false });
  });

  it('a tiny rank reads p1 and a top rank p99', () => {
    expect(rankLabel({ below: 0, equal: 1, total: 5000 })?.text).toBe('p1 of 5,000 in the last hour');
    expect(rankLabel({ below: 4999, equal: 1, total: 5000 })).toEqual({ text: 'p99 of 5,000 in the last hour', slow: true });
  });

  it('is slow from p95', () => {
    expect(rankLabel({ below: 94, equal: 1, total: 100 })?.slow).toBe(false);
    expect(rankLabel({ below: 95, equal: 1, total: 100 })?.slow).toBe(true);
  });

  it('is null below ten samples', () => {
    expect(rankLabel({ below: 3, equal: 1, total: 9 })).toBeNull();
  });
});

describe('rankWindow', () => {
  it('is the hour before the start, ending one millisecond earlier', () => {
    expect(rankWindow('2026-10-22T10:00:00.000Z')).toEqual({
      from: '2026-10-22T09:00:00.000Z',
      to: '2026-10-22T09:59:59.999Z',
    });
  });

  it('is null for an invalid or empty date', () => {
    expect(rankWindow('nope')).toBeNull();
    expect(rankWindow('')).toBeNull();
  });
});
