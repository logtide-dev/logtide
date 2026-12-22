import { describe, it, expect } from 'vitest';
import { arrivalDelay, isNewEpisode, judge, REARM_WINDOWS, windowKinds } from '../../../modules/anomaly/evaluate.js';
import { WINDOW_MS, type Baseline, type Window } from '../../../modules/anomaly/types.js';

const usual: Baseline = {
  median: 1000,
  spread: 250,
  errorMedian: 5,
  errorSpread: 2.2,
  errorRate: 0.005,
  silenceMedian: 1000,
  samples: 16,
  silenceTellable: true,
};
const START = Date.parse('2026-10-05T10:00:00Z');
const window = (i: number, total: number, errors = 5): Window => ({ start: new Date(START + i * WINDOW_MS), total, errors });
const both = (a: Window, b: Window) => judge([a, b], [usual, usual], 'medium');

describe('judge', () => {
  it('needs two windows in a row of the same kind', () => {
    expect(both(window(0, 5000), window(1, 5000))).toBe('high');
    expect(both(window(0, 1000), window(1, 5000))).toBeNull();
    expect(both(window(0, 0, 0), window(1, 5000))).toBeNull();
    expect(both(window(0, 5000), window(2, 5000))).toBeNull();
    expect(judge([window(0, 5000), window(1, 5000)], [usual, null], 'medium')).toBeNull();
  });

  it('tells silence, errors and volume apart', () => {
    expect(both(window(0, 0, 0), window(1, 0, 0))).toBe('silent');
    expect(both(window(0, 1000, 80), window(1, 1000, 90))).toBe('errors');
    expect(both(window(0, 5000, 400), window(1, 5000, 400))).toBe('errors');
    expect(both(window(0, 5000, 400), window(1, 5000, 25))).toBe('high');
  });

  it('does not call errors what more traffic explains', () => {
    expect(windowKinds(window(0, 6000, 32), usual, 'medium')).toEqual(['high']);
  });

  it('asks for more the lower the sensitivity', () => {
    const load = window(0, 2200);
    expect(windowKinds(load, usual, 'high')).toEqual(['high']);
    expect(windowKinds(load, usual, 'medium')).toEqual(['high']);
    expect(windowKinds(load, usual, 'low')).toEqual([]);
  });

  it('tells a silence only where it can', () => {
    expect(windowKinds(window(0, 0, 0), { ...usual, silenceTellable: false }, 'medium')).toEqual([]);
    expect(windowKinds(window(0, 0, 0), { ...usual, silenceMedian: 6 }, 'medium')).toEqual([]);
  });
});

describe('isNewEpisode', () => {
  it('is a new alert only after some quiet', () => {
    const before = new Date(START);
    expect(isNewEpisode(undefined, before)).toBe(true);
    expect(isNewEpisode(before, new Date(START + (REARM_WINDOWS + 1) * WINDOW_MS))).toBe(false);
    expect(isNewEpisode(before, new Date(START + (REARM_WINDOWS + 2) * WINDOW_MS))).toBe(true);
  });
});

describe('arrivalDelay', () => {
  const final = Array.from({ length: 20 }, (_, i) => window(i, 100));

  it('is 0 for a sender on time, and for one that stopped', () => {
    expect(arrivalDelay(final, final)).toBe(0);
    const stopped = final.map((w, i) => (i < 10 ? w : { ...w, total: 0 }));
    expect(arrivalDelay(stopped, stopped)).toBe(0);
  });

  it('measures how late a sender with a slow clock is', () => {
    // Each window read empty when it closed; by window 16 those up to 12 have filled.
    const atClose = [window(10, 0), window(11, 0), window(12, 0)];
    expect(arrivalDelay(atClose, final.slice(0, 17))).toBe(4);
  });

  it('is 0 once a backlog has all arrived', () => {
    const atClose = [window(17, 0), window(18, 0), window(19, 0)];
    expect(arrivalDelay(atClose, final)).toBe(0);
  });
});
