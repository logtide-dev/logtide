import { describe, it, expect } from 'vitest';
import { hasAbsurdDate, markPartialDay } from '../../utils/date-range.js';

describe('hasAbsurdDate', () => {
  it('lets through the dates data can have', () => {
    expect(hasAbsurdDate(new Date('1960-01-01T00:00:00Z'), new Date('2199-12-31T23:59:59Z'))).toBe(false);
  });
  it.each(['9999-12-31T00:00:00Z', '0005-01-01T00:00:00Z', '2200-01-01T00:00:00Z', 'nonsense'])('refuses %s', (value) => {
    expect(hasAbsurdDate(new Date('2026-01-01T00:00:00Z'), new Date(value))).toBe(true);
  });
});

describe('markPartialDay', () => {
  const day = Date.parse('2026-06-10T00:00:00Z');
  const points = [{ time: '2026-06-10T00:00:00.000Z' }, { time: '2026-06-11T00:00:00.000Z' }];
  const mark = (from: string, list = points) => markPartialDay(list, new Date(from), day, (p) => Date.parse(p.time));

  it('marks the day the window starts inside, and only that one', () => {
    expect(mark('2026-06-10T09:00:00Z')).toEqual([{ ...points[0], partial: true }, points[1]]);
  });
  it('marks nothing when the window starts with the day', () => {
    expect(mark('2026-06-10T00:00:00Z')).toEqual(points);
  });
  it('marks nothing when that day has no point', () => {
    expect(mark('2026-06-10T09:00:00Z', [points[1]])).toEqual([points[1]]);
  });
});
