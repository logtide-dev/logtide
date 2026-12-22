import { describe, it, expect } from 'vitest';
import { isValidTimeZone, planZonedDays, zonedDayKey, zonedDayStarts, zonedTimeToInstant, dayIndex, isDeliveryDue, MAX_ZONED_DAYS } from './calendar.js';

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16) + 'Z';
const starts = (from: string, to: string, zone: string) => zonedDayStarts(at(from), at(to), zone).map(iso);
const hours = (list: number[]) => list.slice(1).map((s, i) => (s - list[i]) / 3_600_000);

describe('isValidTimeZone', () => {
  it('takes IANA names and UTC', () => {
    for (const z of ['UTC', 'Europe/Rome', 'Asia/Kathmandu', 'America/Argentina/Buenos_Aires', 'Etc/GMT+5']) {
      expect(isValidTimeZone(z), z).toBe(true);
    }
  });
  it('refuses unknown names, offsets and junk', () => {
    for (const z of ['', 'browser', 'Mars/Olympus', '+05:00', '-0300', "UTC'; --", 'a'.repeat(200)]) {
      expect(isValidTimeZone(z), z).toBe(false);
    }
  });
});

describe('zonedDayStarts', () => {
  it('returns the day holding from and every later day up to to', () => {
    expect(starts('2026-06-10T12:00Z', '2026-06-12T12:00Z', 'Europe/Rome')).toEqual([
      '2026-06-09T22:00Z', '2026-06-10T22:00Z', '2026-06-11T22:00Z',
    ]);
  });
  it('gives a day of 23 hours and one of 25 hours at the daylight saving changes', () => {
    expect(hours(zonedDayStarts(at('2026-03-28T12:00Z'), at('2026-03-31T00:00Z'), 'Europe/Rome'))).toEqual([24, 23, 24]);
    expect(hours(zonedDayStarts(at('2026-10-24T12:00Z'), at('2026-10-26T12:00Z'), 'Europe/Rome'))).toEqual([24, 25]);
  });
  it('handles zones with 30 and 45 minutes', () => {
    expect(starts('2026-06-10T00:00Z', '2026-06-10T01:00Z', 'Asia/Kolkata')).toEqual(['2026-06-09T18:30Z']);
    expect(starts('2026-06-10T00:00Z', '2026-06-10T01:00Z', 'Asia/Kathmandu')).toEqual(['2026-06-09T18:15Z']);
  });
  it('starts a day with no midnight at its first instant (Santiago springs forward at 00:00)', () => {
    expect(starts('2026-09-06T12:00Z', '2026-09-06T13:00Z', 'America/Santiago')).toEqual(['2026-09-06T04:00Z']);
  });
  it('starts a day once when the clock goes back to the day before at 00:00', () => {
    expect(starts('2026-04-05T12:00Z', '2026-04-05T13:00Z', 'America/Santiago')).toEqual(['2026-04-05T04:00Z']);
  });
  it('names the local day of an instant', () => {
    expect(zonedDayKey(at('2026-06-09T23:00Z'), 'Europe/Rome')).toBe('2026-06-10');
    expect(zonedDayKey(at('2026-06-10T01:00Z'), 'America/New_York')).toBe('2026-06-09');
  });
});

describe('zonedTimeToInstant', () => {
  it('finds the instant of a wall clock hour', () => {
    expect(iso(zonedTimeToInstant('2026-06-10', 8, 'Europe/Rome'))).toBe('2026-06-10T06:00Z');
    expect(iso(zonedTimeToInstant('2026-06-10', 8, 'Asia/Kathmandu'))).toBe('2026-06-10T02:15Z');
  });
  it('moves a skipped hour forward and takes the first of a repeated one', () => {
    expect(iso(zonedTimeToInstant('2026-03-29', 2, 'Europe/Rome'))).toBe('2026-03-29T01:00Z');
    expect(iso(zonedTimeToInstant('2026-10-25', 2, 'Europe/Rome'))).toBe('2026-10-25T00:00Z');
  });
});

describe('planZonedDays', () => {
  const from = at('2026-06-01T10:00Z');
  const to = at('2026-06-08T10:00Z');

  it('stays on UTC days with no zone, with UTC and with a zone equal to UTC in the range', () => {
    expect(planZonedDays(from, to, undefined, 900)).toBeNull();
    expect(planZonedDays(from, to, 'UTC', 900)).toBeNull();
    expect(planZonedDays(at('2026-01-05T00:00Z'), at('2026-01-09T00:00Z'), 'Europe/London', 3600)).toBeNull();
  });
  it('folds hours for whole hour zones', () => {
    const plan = planZonedDays(from, to, 'Europe/Rome', 3600)!;
    expect(plan.stepSeconds).toBe(3600);
    expect(plan.zone).toBe('Europe/Rome');
    expect(iso(plan.starts[0])).toBe('2026-05-31T22:00Z');
    expect(plan.starts).toHaveLength(8);
  });
  it('needs quarter hours for 30 and 45 minute zones, and gives up without them', () => {
    expect(planZonedDays(from, to, 'Asia/Kolkata', 900)!.stepSeconds).toBe(900);
    expect(planZonedDays(from, to, 'Asia/Kathmandu', 900)!.stepSeconds).toBe(900);
    expect(planZonedDays(from, to, 'Asia/Kolkata', 3600)).toBeNull();
  });
  it('gives up on a half hour daylight saving zone only while it is off the hour', () => {
    // Lord Howe is +10:30 in June and +11 in January.
    expect(planZonedDays(from, to, 'Australia/Lord_Howe', 3600)).toBeNull();
    expect(planZonedDays(at('2026-01-10T00:00Z'), at('2026-01-12T00:00Z'), 'Australia/Lord_Howe', 3600)).not.toBeNull();
  });
  it('places an instant on its day', () => {
    const plan = planZonedDays(from, to, 'Europe/Rome', 3600)!;
    expect(dayIndex(plan.starts, at('2026-06-01T21:00Z'))).toBe(0);
    expect(dayIndex(plan.starts, at('2026-06-01T22:00Z'))).toBe(1);
    expect(dayIndex(plan.starts, at('2026-05-01T00:00Z'))).toBe(-1);
  });
});

describe('isDeliveryDue', () => {
  /** The full UTC hours of a span at which a delivery is due. */
  const due = (from: string, hours: number, zone: string, hour: number, weekday: number | null = null) =>
    Array.from({ length: hours }, (_, i) => at(from) + i * 3_600_000)
      .filter((now) => isDeliveryDue(now + 4000, zone, hour, weekday))
      .map(iso);

  it('keeps UTC deliveries on their hour', () => {
    expect(due('2026-06-10T00:00Z', 24, 'UTC', 8)).toEqual(['2026-06-10T08:00Z']);
  });
  it('follows the local hour across a daylight saving change', () => {
    expect(due('2026-03-28T00:00Z', 24, 'Europe/Rome', 8)).toEqual(['2026-03-28T07:00Z']);
    expect(due('2026-03-29T00:00Z', 24, 'Europe/Rome', 8)).toEqual(['2026-03-29T06:00Z']);
  });
  it('sends at the first full hour in zones with minutes', () => {
    // 08:00 in Kolkata is 02:30 UTC, in Kathmandu 02:15.
    expect(due('2026-06-10T00:00Z', 24, 'Asia/Kolkata', 8)).toEqual(['2026-06-10T03:00Z']);
    expect(due('2026-06-10T00:00Z', 24, 'Asia/Kathmandu', 8)).toEqual(['2026-06-10T03:00Z']);
  });
  it('sends once on a day that skips or repeats the hour', () => {
    expect(due('2026-03-28T22:00Z', 24, 'Europe/Rome', 2)).toEqual(['2026-03-29T01:00Z']);
    expect(due('2026-10-24T22:00Z', 25, 'Europe/Rome', 2)).toEqual(['2026-10-25T00:00Z']);
  });
  it('takes the weekday of the zone', () => {
    // Monday 01:00 in Tokyo is Sunday 16:00 UTC.
    expect(due('2026-06-07T00:00Z', 48, 'Asia/Tokyo', 1, 1)).toEqual(['2026-06-07T16:00Z']);
  });
  it('falls back to UTC for a zone it does not know', () => {
    expect(due('2026-06-10T00:00Z', 24, 'Mars/Olympus', 8)).toEqual(['2026-06-10T08:00Z']);
  });
});

describe('ranges nobody can chart by day', () => {
  it('gives UTC days, at once, for far years and very long ranges', () => {
    const t0 = Date.now();
    for (const [from, to] of [
      ['9999-12-30T00:00:00Z', '9999-12-31T23:00:00Z'],
      ['0005-06-01T00:00:00Z', '0005-06-10T00:00:00Z'],
      ['1800-01-01T00:00:00Z', '2026-06-10T00:00:00Z'],
      ['2026-01-01T00:00:00Z', '2126-01-01T00:00:00Z'],
      ['2025-01-01T00:00:00Z', '2026-06-10T00:00:00Z'],
      ['not a date', '2026-06-10T00:00:00Z'],
    ]) {
      expect(planZonedDays(at(from), at(to), 'Europe/Rome', 3600), `${from} ${to}`).toBeNull();
    }
    expect(Date.now() - t0).toBeLessThan(200);
  });
  it('still follows a zone over a year', () => {
    expect(planZonedDays(at('2025-06-10T00:00:00Z'), at('2026-06-10T00:00:00Z'), 'Europe/Rome', 3600)).not.toBeNull();
  });
  it('never walks past its count, whatever it is given', () => {
    expect(zonedDayStarts(at('9999-12-30T00:00:00Z'), at('9999-12-31T23:00:00Z'), 'Europe/Rome').length).toBeLessThanOrEqual(MAX_ZONED_DAYS + 1);
    expect(zonedDayStarts(at('1970-01-01T00:00:00Z'), at('2070-01-01T00:00:00Z'), 'UTC')).toHaveLength(MAX_ZONED_DAYS + 1);
  });
});
