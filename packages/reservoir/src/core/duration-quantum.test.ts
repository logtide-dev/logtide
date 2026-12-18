import { describe, expect, it } from 'vitest';
import { durationQuantum, quantilesOfQuanta, quantumValue, quantumWidth } from './duration-quantum.js';

describe('duration quanta', () => {
  it('keeps short durations and the edges of the powers of two', () => {
    expect([0, 1, 63, 64, 65, 66, 127, 128, 131, 132].map(durationQuantum)).toEqual([0, 1, 63, 64, 64, 66, 126, 128, 128, 132]);
    expect([0, 63, 64, 128, 1024].map(quantumWidth)).toEqual([1, 1, 2, 4, 32]);
    expect(durationQuantum(-5)).toBe(0);
  });

  it('stands for every duration of the quantum within 1.6 percent, and is stable', () => {
    for (let d = 1; d < 5_000_000; d = Math.ceil(d * 1.013)) {
      const q = durationQuantum(d);
      expect(Math.abs(quantumValue(q) - d) / d).toBeLessThanOrEqual(1 / 64);
      expect(durationQuantum(q)).toBe(q);
    }
  });

  it('ranks like percentile_cont', () => {
    expect(quantilesOfQuanta([[10, 1], [20, 1]], [0, 0.5, 1])).toEqual([10, 15, 20]);
    expect(quantilesOfQuanta([[5, 3], [1, 1], [5, 1]], [0.5, 0.25])).toEqual([5, 5]);
    expect(quantilesOfQuanta([[7, 1]], [0.5, 0.95, 0.99])).toEqual([7, 7, 7]);
    expect(quantilesOfQuanta([], [0.5])).toBeNull();
  });
});
