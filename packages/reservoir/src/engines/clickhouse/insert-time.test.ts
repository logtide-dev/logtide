import { describe, expect, it } from 'vitest';
import { insertTime } from './query-translator.js';

describe('insertTime', () => {
  it.each([
    ['2026-12-23T14:20:48.764Z', '1798035648.764'],
    ['2026-12-23T14:20:48.000Z', '1798035648.000'],
    ['2026-12-23T14:20:48.007Z', '1798035648.007'],
    ['1970-01-01T00:02:03.004Z', '0000000123.004'],
    ['1970-01-01T00:00:00.000Z', '0000000000.000'],
  ])('%s', (iso, text) => {
    expect(insertTime(new Date(iso))).toBe(text);
  });

  it('keeps every millisecond', () => {
    for (let ms = 1_798_035_648_000; ms < 1_798_035_649_000; ms++) {
      expect(Math.round(Number(insertTime(new Date(ms))) * 1000)).toBe(ms);
    }
  });
});
