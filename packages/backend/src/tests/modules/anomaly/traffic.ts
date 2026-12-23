/** Seeded traffic for the volume detector tests. */

import { indexHistory, localSlot } from '../../../modules/anomaly/baseline.js';
import { evaluatePair, isNewEpisode } from '../../../modules/anomaly/evaluate.js';
import { WINDOW_MS, type AnomalyKind, type Episode, type Sensitivity, type Window } from '../../../modules/anomaly/types.js';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const PER_DAY = DAY_MS / WINDOW_MS;

export function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const gauss = () => Math.sqrt(-2 * Math.log(next() || 1e-12)) * Math.cos(2 * Math.PI * next());
  const poisson = (mean: number) => {
    if (mean <= 0) return 0;
    if (mean > 60) return Math.max(0, Math.round(mean + Math.sqrt(mean) * gauss()));
    const limit = Math.exp(-mean);
    let k = 0;
    for (let p = next(); p > limit; p *= next()) k++;
    return k;
  };
  return { next, gauss, poisson };
}

export type Rng = ReturnType<typeof random>;

export interface Moment {
  /** Days since the start. */
  day: number;
  /** 0 is Sunday, local. */
  weekday: number;
  /** Local hour with its fraction. */
  hour: number;
  weekend: boolean;
}

export interface Traffic {
  logs: (m: Moment, r: Rng) => number;
  /** Errors as a share of the logs. */
  errorShare?: number;
  /** Extra errors of the window. */
  errors?: (m: Moment, r: Rng) => number;
  /** Day to day change of level (lognormal sigma). */
  daily?: number;
}

const officeLogs = (m: Moment) => (m.hour > 7 && m.hour < 19 && !m.weekend ? 400 * Math.max(0, Math.sin((Math.PI * (m.hour - 7)) / 12)) : 8);

export const TRAFFIC: Record<string, Traffic> = {
  // the five of the design's simulation
  office: { logs: officeLogs },
  steady: { logs: () => 1000 },
  low: { logs: () => 6 },
  cron: { logs: (m) => (m.hour >= 2 && m.hour < 2.5 ? 3000 : 2) },
  bursty: { logs: (_, r) => 100 * Math.exp(r.gauss()) },
  // and more
  shop: {
    logs: (m) => (80 + 900 * Math.exp(-(((m.hour - 21) / 3) ** 2)) + 300 * Math.exp(-(((m.hour - 13) / 2) ** 2))) * (m.weekend ? 1.6 : 1),
  },
  hourlyBatch: { logs: (m) => (m.hour % 1 === 0 ? 2500 : 300) },
  heartbeat: { logs: () => 30, daily: 0 },
  autoscaled: { logs: (m, r) => (600 + 400 * Math.sin((Math.PI * (m.hour - 9)) / 12)) * Math.exp(0.25 * r.gauss()) },
  deploys: {
    logs: () => 500,
    errors: (_, r) => (r.next() < 1 / 300 ? 150 : 0),
  },
  weekdayJob: { logs: (m) => (!m.weekend && m.hour >= 1 && m.hour < 2 ? 5000 : 0) },
  jobQueue: { logs: (_, r) => (r.next() < 0.03 ? 4000 : 120) },
  smallApi: { logs: (m) => (m.weekend ? 25 : 40 + 60 * Math.max(0, Math.sin((Math.PI * (m.hour - 6)) / 14))) },
};

export interface SeriesOptions {
  days: number;
  seed: number;
  tz?: string;
  /** UTC start; defaults to a Monday in October. */
  from?: Date;
  /** Zone the service's own schedule follows, when not the detector's. */
  scheduleTz?: string;
  holidays?: number[];
  growthPerWeek?: number;
}

export function series(traffic: Traffic, options: SeriesOptions): Window[] {
  const { days, seed, tz = 'UTC', holidays = [], growthPerWeek = 0 } = options;
  const schedule = options.scheduleTz ?? tz;
  const from = (options.from ?? new Date('2026-09-07T00:00:00Z')).getTime();
  const r = random(seed);
  const sigma = traffic.daily ?? 0.15;
  const levels = new Map<number, number>();
  const startDay = localSlot(new Date(from), schedule).day;
  return Array.from({ length: days * PER_DAY }, (_, i) => {
    const start = new Date(from + i * WINDOW_MS);
    const local = localSlot(start, schedule);
    const day = local.day - startDay;
    const weekday = (local.day + 4) % 7;
    const moment = { day, weekday, hour: local.slot / 4, weekend: weekday === 0 || weekday === 6 || holidays.includes(day) };
    let level = levels.get(day);
    if (level === undefined) levels.set(day, (level = Math.exp(r.gauss() * sigma)));
    const mean = traffic.logs(moment, r) * level * (1 + growthPerWeek) ** (i / (7 * PER_DAY));
    const total = r.poisson(mean);
    const errors = r.poisson(total * (traffic.errorShare ?? 0.005)) + (traffic.errors?.(moment, r) ?? 0);
    return { start, total: Math.max(total, errors), errors };
  });
}

/**
 * The detector as it would run: one judgement per closed window, anomalous
 * windows marked as it goes. Judges from index `begin` to `end`.
 */
export function replay(windows: Window[], sensitivity: Sensitivity, tz: string, begin = 0, end = windows.length) {
  const history = indexHistory(windows, tz);
  const episodes: Episode[] = [];
  const anomalies: { kind: AnomalyKind; index: number }[] = [];
  const latest: Partial<Record<AnomalyKind, Date>> = {};
  for (let i = Math.max(1, begin); i < end; i++) {
    const { kind } = evaluatePair(history, [windows[i - 1], windows[i]], sensitivity);
    if (!kind) continue;
    windows[i - 1].anomalous = true;
    windows[i].anomalous = true;
    anomalies.push({ kind, index: i });
    if (isNewEpisode(latest[kind], windows[i].start)) episodes.push({ kind, at: windows[i].start });
    latest[kind] = windows[i].start;
  }
  return { episodes, anomalies };
}

export const copy = (windows: Window[]) => windows.map((w) => ({ ...w }));
