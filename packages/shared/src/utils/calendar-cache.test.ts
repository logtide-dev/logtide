import { describe, it, expect } from 'vitest';
import { isValidTimeZone, zoneCacheSizes, zonedDayKey } from './calendar.js';

/** The same zone written with its letters in other cases. */
function spelling(n: number): string {
  let bit = 0;
  return 'America/Argentina/Buenos_Aires'.replace(/[a-z]/gi, (c) =>
    (n >> bit++ % 24) & 1 ? c.toUpperCase() : c.toLowerCase(),
  );
}

describe('zone formatters', () => {
  it('are one per zone, however it is written', () => {
    const before = zoneCacheSizes().formatters;
    for (let i = 0; i < 3000; i++) expect(isValidTimeZone(spelling(i))).toBe(true);
    const after = zoneCacheSizes();
    expect(after.formatters - before).toBeLessThanOrEqual(1);
    expect(after.spellings).toBeLessThanOrEqual(2000);
    expect(zonedDayKey(Date.UTC(2026, 0, 1, 1), spelling(5))).toBe('2025-12-31');
  });
});
