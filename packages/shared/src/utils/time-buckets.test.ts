import { describe, it, expect } from 'vitest';
import { timeSeriesBucketSeconds } from './time-buckets.js';

const HOUR = 3600 * 1000;

describe('timeSeriesBucketSeconds', () => {
  it.each([
    [0, 60],
    [HOUR, 60],
    [HOUR + 1, 300],
    [6 * HOUR, 300],
    [6 * HOUR + 1, 900],
    [12 * HOUR, 900],
    [12 * HOUR + 1, 3600],
    [14 * 24 * HOUR, 3600],
    [14 * 24 * HOUR + 1, 86400],
    [30 * 24 * HOUR, 86400],
  ])('windowMs %i gives %i seconds', (windowMs, expected) => {
    expect(timeSeriesBucketSeconds(windowMs)).toBe(expected);
  });
});
