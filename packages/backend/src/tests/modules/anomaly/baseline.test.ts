import { describe, it, expect } from 'vitest';
import { baselineAt, baselineFor, indexHistory, localSlot, neededRanges } from '../../../modules/anomaly/baseline.js';
import { WINDOW_MS, type Window } from '../../../modules/anomaly/types.js';
import { DAY_MS, PER_DAY, TRAFFIC, series } from './traffic.js';

const FROM = new Date('2026-09-07T00:00:00Z');
const at = (days: number, hour = 10) => new Date(FROM.getTime() + days * DAY_MS + hour * 3_600_000);

function constant(days: number, total: number | ((i: number) => number)): Window[] {
  return Array.from({ length: days * PER_DAY }, (_, i) => ({
    start: new Date(FROM.getTime() + i * WINDOW_MS),
    total: typeof total === 'number' ? total : total(i),
    errors: 0,
  }));
}

describe('localSlot', () => {
  const slot = (iso: string, tz: string) => localSlot(new Date(iso), tz).slot / 4;

  it('follows daylight saving on the 23 and 25 hour days', () => {
    expect(slot('2027-03-28T00:45:00Z', 'Europe/Rome')).toBe(1.75);
    expect(slot('2027-03-28T01:00:00Z', 'Europe/Rome')).toBe(3);
    // 02:00 to 03:00 happens twice
    expect(slot('2026-10-25T00:00:00Z', 'Europe/Rome')).toBe(2);
    expect(slot('2026-10-25T01:00:00Z', 'Europe/Rome')).toBe(2);
  });

  it('handles zones off by minutes', () => {
    expect(slot('2026-09-07T00:00:00Z', 'Asia/Kolkata')).toBe(5.5);
    expect(slot('2026-09-07T00:00:00Z', 'Asia/Kathmandu')).toBe(5.75);
    expect(slot('2026-09-07T00:00:00Z', 'Australia/Lord_Howe')).toBe(10.5);
  });
});

describe('neededRanges', () => {
  it.each(['UTC', 'Europe/Rome', 'Asia/Kathmandu', 'Australia/Lord_Howe'])(
    '%s: the sampled windows give the same baseline as all of them',
    (tz) => {
      // Two months over the autumn change of clocks in Europe, and the spring one in the south.
      const all = series(TRAFFIC.shop, { days: 63, seed: 5, tz, from: new Date('2026-09-14T00:00:00Z') });
      const full = indexHistory(all, tz);
      for (let i = 38 * PER_DAY; i < all.length; i += 173) {
        const at = all[i].start;
        const ranges = neededRanges(at, tz);
        const sampled = all.filter((w) => ranges.some(([from, to]) => w.start.getTime() >= from && w.start.getTime() < to));
        expect(sampled.length).toBeLessThan(36 * 4 * 2);
        const history = indexHistory(sampled, tz);
        history.days = full.days;
        history.first = full.first;
        expect(baselineAt(history, at)).toEqual(baselineAt(full, at));
      }
    },
  );
});

describe('baselineFor', () => {
  it('needs 14 days of history and is there at exactly 14', () => {
    const history = constant(20, 500);
    expect(baselineFor(history, new Date(at(14, 0).getTime() - WINDOW_MS), 'UTC')).toBeNull();
    expect(baselineFor(history, at(14, 0), 'UTC')).toMatchObject({ median: 500, spread: 125 });
  });

  it('needs two weeks holding the hour, whatever the age of the history', () => {
    const gap = constant(28, 500).filter((w) => w.start < at(7, 0) || w.start >= at(21, 0));
    expect(baselineFor(gap, at(21), 'UTC')).toBeNull();
    expect(baselineFor(gap, at(28), 'UTC')).toMatchObject({ median: 500 });
  });

  it('does not count a gap as silence', () => {
    const gap = constant(35, 500).filter((w) => w.start < at(20, 0) || w.start >= at(23, 0));
    expect(baselineFor(gap, at(30), 'UTC')).toMatchObject({ median: 500, silenceTellable: true });
  });

  it('ignores windows dated after the one judged', () => {
    const ahead = constant(40, (i) => (i < 21 * PER_DAY ? 500 : 90_000));
    expect(baselineFor(ahead, at(21, 0), 'UTC')).toMatchObject({ median: 500 });
  });

  it('leaves anomalous and incident windows out, but not all there is', () => {
    const history = constant(29, 500);
    const spoil = (week: number, flag: 'anomalous' | 'incident') => {
      for (const w of history) {
        if (w.start >= at(week * 7, 0) && w.start < at(week * 7 + 1, 0)) Object.assign(w, { total: 9000, [flag]: true });
      }
    };
    spoil(2, 'anomalous');
    spoil(3, 'incident');
    expect(baselineFor(history, at(28), 'UTC')).toMatchObject({ median: 500, samples: 8 });
    for (const w of history) w.anomalous = true;
    expect(baselineFor(history, at(28), 'UTC')).toMatchObject({ median: 500 });
  });

  it('knows a job that always runs in the first quarter of the hour', () => {
    const job = constant(28, (i) => (i % PER_DAY === 8 || i % PER_DAY === 9 ? 3000 : 2));
    for (const hour of [2, 2.25]) expect(baselineFor(job, at(21, hour), 'UTC')!.median).toBe(3000);
    expect(baselineFor(job, at(21, 2.5), 'UTC')!.silenceMedian).toBe(2);
  });

  it('gives the same answer whatever the order of the windows', () => {
    const history = series(TRAFFIC.shop, { days: 30, seed: 4 });
    const shuffled = [...history].sort((a, b) => a.total - b.total || a.errors - b.errors);
    const expected = baselineAt(indexHistory(history, 'Europe/Rome'), at(28));
    expect(expected).not.toBeNull();
    expect(baselineAt(indexHistory(shuffled, 'Europe/Rome'), at(28))).toEqual(expected);
  });
});
