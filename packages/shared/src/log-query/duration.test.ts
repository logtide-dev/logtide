import { describe, it, expect } from 'vitest';
import { parseDurationMs } from './duration.js';

describe('parseDurationMs', () => {
  it('is exact for every whole microsecond', () => {
    for (let us = 1; us <= 100000; us++) expect(parseDurationMs(`${us}us`)).toBe(us / 1000);
  });

  it('is exact for whole nanoseconds', () => {
    for (let ns = 1; ns <= 20000; ns++) expect(parseDurationMs(`${ns}ns`)).toBe(ns / 1e6);
  });

  it('equals the typed milliseconds for decimal seconds', () => {
    for (let ms = 1; ms <= 20000; ms++) {
      const s = (ms / 1000).toFixed(3);
      expect(parseDurationMs(`${s}s`)).toBe(Number(`${ms}`));
    }
    expect(parseDurationMs('1.001s')).toBe(1001);
  });

  it('keeps plain numbers, ms, minutes and hours', () => {
    expect(parseDurationMs('500')).toBe(500);
    expect(parseDurationMs('1.5ms')).toBe(1.5);
    expect(parseDurationMs('2m')).toBe(120000);
    expect(parseDurationMs('1.5h')).toBe(5400000);
    expect(parseDurationMs('1e3us')).toBe(1);
    expect(parseDurationMs('1e999s')).toBeNull();
    expect(parseDurationMs('5xs')).toBeNull();
  });
});
