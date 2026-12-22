import { describe, it, expect } from 'vitest';
import { backtest } from '../../../modules/anomaly/backtest.js';
import type { AnomalyKind, Window } from '../../../modules/anomaly/types.js';
import { DAY_MS, PER_DAY, TRAFFIC, copy, replay, series, type SeriesOptions, type Traffic } from './traffic.js';

/** A detector sees 35 stored days, then runs for four weeks. */
const HISTORY = 35;
const DAYS = HISTORY + 28;
const SEEDS = [1, 2, 3];

const dayOf = (windows: Window[], at: Date) => Math.floor((at.getTime() - windows[0].start.getTime()) / DAY_MS);

function liveAlerts(windows: Window[], tz = 'UTC', from = HISTORY) {
  return replay(copy(windows), 'medium', tz)
    .episodes.map((e) => ({ kind: e.kind, day: dayOf(windows, e.at) }))
    .filter((e) => e.day >= from);
}

const make = (traffic: Traffic, seed: number, options: Partial<SeriesOptions> = {}) =>
  series(traffic, { days: DAYS, seed, ...options });

describe('false alarms in four weeks, medium sensitivity', () => {
  const regular = ['office', 'steady', 'low', 'cron', 'shop', 'hourlyBatch', 'heartbeat', 'deploys', 'weekdayJob', 'smallApi'];

  it.each(regular)('%s is proposed and stays within one', (name) => {
    for (const seed of SEEDS) {
      const all = make(TRAFFIC[name], seed);
      const trial = backtest(all.slice(0, HISTORY * PER_DAY), 'medium', 'UTC');
      expect(trial).toMatchObject({ enough: true, irregular: false });
      expect(liveAlerts(all).length).toBeLessThanOrEqual(1);
    }
  });

  it.each(['bursty', 'jobQueue'])('%s is too irregular', (name) => {
    for (const seed of SEEDS) {
      const trial = backtest(make(TRAFFIC[name], seed).slice(0, HISTORY * PER_DAY), 'medium', 'UTC');
      expect(trial.irregular).toBe(true);
      expect(trial.alerts).toBeGreaterThan(0);
    }
  });

  it('autoscaled, noisy from a window to the next, is proposed only when it stays within one', () => {
    for (const seed of SEEDS) {
      const all = make(TRAFFIC.autoscaled, seed);
      if (backtest(all.slice(0, HISTORY * PER_DAY), 'medium', 'UTC').irregular) continue;
      expect(liveAlerts(all).length).toBeLessThanOrEqual(1);
    }
  });
});

/** Replaces eight windows from `day` at `hour` and returns after how many the kind was confirmed. */
function delayOf(traffic: Traffic, kind: AnomalyKind, hour: number, change: (w: Window) => void): number | null {
  const at = HISTORY * PER_DAY + hour * 4;
  const windows = series(traffic, { days: HISTORY + 1, seed: 2 });
  windows.slice(at, at + 8).forEach(change);
  const hit = replay(windows, 'medium', 'UTC', 0, at + 8).anomalies.find((a) => a.index >= at && a.kind === kind);
  return hit ? hit.index - at + 1 : null;
}

describe('detection', () => {
  const silence = (w: Window) => Object.assign(w, { total: 0, errors: 0 });
  const spike = (w: Window) => Object.assign(w, { total: Math.max(w.total * 4, 400) });
  const failures = (w: Window) => {
    const errors = Math.max(60, Math.round(w.total * 0.1));
    Object.assign(w, { errors, total: Math.max(w.total, errors) });
  };

  it.each(['steady', 'shop', 'hourlyBatch', 'heartbeat', 'smallApi'])('%s: all three within two windows', (name) => {
    for (const hour of [3, 10, 20]) {
      expect(delayOf(TRAFFIC[name], 'silent', hour, silence)).toBe(2);
      expect(delayOf(TRAFFIC[name], 'high', hour, spike)).toBe(2);
      expect(delayOf(TRAFFIC[name], 'errors', hour, failures)).toBe(2);
    }
  });

  it('office: silence by day, rises at any hour', () => {
    expect(delayOf(TRAFFIC.office, 'silent', 10, silence)).toBe(2);
    expect(delayOf(TRAFFIC.office, 'high', 3, spike)).toBe(2);
    expect(delayOf(TRAFFIC.office, 'errors', 10, failures)).toBe(2);
  });

  it('says where a silence cannot be told', () => {
    for (const name of ['weekdayJob', 'cron', 'low']) {
      const trial = backtest(series(TRAFFIC[name], { days: HISTORY, seed: 1 }), 'medium', 'UTC');
      expect(trial.silenceCoverage).toBeLessThan(0.1);
    }
    expect(backtest(series(TRAFFIC.steady, { days: HISTORY, seed: 1 }), 'medium', 'UTC').silenceCoverage).toBe(1);
  });
});

describe('calendar', () => {
  const changes = [
    ['autumn', '2026-09-28'],
    ['spring', '2027-02-22'],
  ];

  it.each(changes)('%s change of clocks: none in local time, many if hours were compared in UTC', (_, day) => {
    let inUtc = 0;
    for (const name of ['office', 'cron', 'shop']) {
      const all = make(TRAFFIC[name], 1, { tz: 'Europe/Rome', from: new Date(`${day}T00:00:00Z`) });
      expect(liveAlerts(all, 'Europe/Rome', 14)).toEqual([]);
      inUtc += liveAlerts(all, 'UTC', 14).length;
    }
    expect(inUtc).toBeGreaterThanOrEqual(6);
  });

  it('a job scheduled in UTC moves for the detector, which gets used to it within days', () => {
    const all = make(TRAFFIC.cron, 1, { tz: 'Europe/Rome', scheduleTz: 'UTC', from: new Date('2026-09-28T00:00:00Z') });
    const alerts = liveAlerts(all, 'Europe/Rome', 14);
    expect(alerts.length).toBeLessThanOrEqual(4);
    // clocks change on day 27
    expect(alerts.every((a) => a.day >= 27 && a.day <= 30)).toBe(true);
  });

  it.each(['Asia/Kolkata', 'Asia/Kathmandu', 'Australia/Lord_Howe'])('%s', (tz) => {
    expect(liveAlerts(make(TRAFFIC.office, 1, { tz }), tz, 14)).toEqual([]);
  });

  it.each(['office', 'steady', 'weekdayJob'])('a holiday does not alarm %s', (name) => {
    for (const seed of SEEDS) expect(liveAlerts(make(TRAFFIC[name], seed, { holidays: [36] }))).toEqual([]);
  });
});

describe('change', () => {
  // Fifteen percent a week is nearly double in a month: one more notice then.
  it.each([
    [0.1, 1],
    [0.15, 2],
  ])('a service growing %d a week stays within %d in four weeks', (growthPerWeek, most) => {
    for (const name of ['office', 'steady', 'shop']) {
      for (const seed of SEEDS) {
        expect(liveAlerts(make(TRAFFIC[name], seed, { growthPerWeek })).length).toBeLessThanOrEqual(most);
      }
    }
  });

  /** The traffic itself changes on the day the live run starts. */
  const changed = (name: string, seed: number, factor: number, errors = 0) => {
    const base = TRAFFIC[name];
    const since = (day: number) => day >= HISTORY;
    return make(
      {
        ...base,
        logs: (m, r) => base.logs(m, r) * (since(m.day) ? factor : 1) + (since(m.day) ? errors : 0),
        errors: (m, r) => (base.errors?.(m, r) ?? 0) + (since(m.day) ? errors : 0),
      },
      seed,
    );
  };

  it.each(['steady', 'heartbeat', 'smallApi'])('%s: five times the logs is told, then accepted', (name) => {
    for (const seed of SEEDS) {
      expect(liveAlerts(changed(name, seed, 5))).toEqual([{ kind: 'high', day: HISTORY }]);
    }
  });

  it.each(['office', 'shop'])('%s: a new level is accepted within a week, a few notices at most', (name) => {
    for (const seed of SEEDS) {
      const all = changed(name, seed, 5);
      const alerts = liveAlerts(all);
      expect(alerts[0]).toEqual({ kind: 'high', day: HISTORY });
      expect(alerts.length).toBeLessThanOrEqual(6);
      expect(liveAlerts(all, 'UTC', HISTORY + 21)).toEqual([]);
    }
  });

  it('a lasting rise of errors is told once', () => {
    expect(liveAlerts(changed('steady', 1, 1, 100))).toEqual([{ kind: 'errors', day: HISTORY }]);
  });

  it('a service switched off or renamed is told once', () => {
    for (const name of ['steady', 'shop', 'smallApi']) {
      expect(liveAlerts(changed(name, 1, 0))).toEqual([{ kind: 'silent', day: HISTORY }]);
    }
  });

  it('days inside an incident do not become the level', () => {
    const all = make(TRAFFIC.steady, 1).map((w, i) => {
      const day = Math.floor(i / PER_DAY);
      return day >= 28 && day < 33 ? { ...w, total: w.total * 6, incident: true } : w;
    });
    all.slice(36 * PER_DAY + 40, 36 * PER_DAY + 48).forEach((w) => (w.total *= 6));
    expect(liveAlerts(all)).toEqual([{ kind: 'high', day: 36 }]);
  });
});

describe('backtest', () => {
  it('says nothing under 14 days', () => {
    expect(backtest([], 'medium', 'UTC').enough).toBe(false);
    const short = series(TRAFFIC.steady, { days: 14, seed: 1 }).slice(1);
    expect(backtest(short, 'medium', 'UTC')).toMatchObject({ enough: false, evaluatedDays: 0, alerts: 0 });
  });

  it('judges a history of exactly 14 days, each week against the other', () => {
    const result = backtest(series(TRAFFIC.steady, { days: 14, seed: 1 }), 'medium', 'UTC');
    expect(result).toMatchObject({ enough: true, irregular: false, evaluatedDays: 14 });
    expect(backtest(series(TRAFFIC.bursty, { days: 14, seed: 1 }), 'medium', 'UTC').irregular).toBe(true);
  });

  it('is deterministic and leaves its input alone', () => {
    const history = series(TRAFFIC.jobQueue, { days: 35, seed: 3 });
    const before = copy(history);
    const first = backtest(history, 'medium', 'UTC');
    expect(backtest([...history].reverse(), 'medium', 'UTC')).toEqual(first);
    expect(history).toEqual(before);
  });
});
