import { describe, it, expect } from 'vitest';
import { expectedDailySpans, parseRate, rateError } from './sampling-estimate';

describe('expectedDailySpans', () => {
  it('TP01 divides what was received over 7 days and applies the rate', () => {
    expect(expectedDailySpans(700000, 300000, 25)).toBe(35714);
    expect(expectedDailySpans(700000, 0, 10)).toBe(10000);
  });
});

describe('parseRate', () => {
  it('TP02 accepts 0.1 to 100 with up to three decimals', () => {
    expect(parseRate('0.1')).toBe(0.1);
    expect(parseRate('100')).toBe(100);
    expect(parseRate('12.345')).toBe(12.345);
    expect(parseRate(' 25 ')).toBe(25);
  });

  it('TP02 rejects everything else', () => {
    for (const bad of ['0.05', '100.1', '', '1e1', '12.3456', '12,5', '-5', 'abc', '0', '1.']) {
      expect(parseRate(bad), bad).toBeNull();
    }
  });
});

describe('rateError', () => {
  it('says what is wrong, null when the value is fine', () => {
    expect(rateError('25')).toBeNull();
    expect(rateError('')).toMatch(/between 0.1 and 100/);
    expect(rateError('12,5')).toMatch(/dot/);
    expect(rateError('100.1')).toMatch(/between 0.1 and 100/);
    expect(rateError('12.3456')).toMatch(/3 decimals/);
    expect(rateError('abc')).toMatch(/number/);
  });
});
