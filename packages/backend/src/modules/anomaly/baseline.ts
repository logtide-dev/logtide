/**
 * What is usual for a window: the median of the same hour of the week over the
 * last four weeks (never under last week's), in the detector's time zone, with
 * a robust spread.
 *
 * A lasting change is accepted without waiting for the weeks to turn: when the
 * same hour was off by the same factor on 3 of the last 7 days, the reference
 * follows it (and a silence seen at that hour on 3 days is no longer one).
 */

import { WINDOW_MS, type Baseline, type Window } from './types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const SLOTS_PER_DAY = DAY_MS / WINDOW_MS;
const SLOTS_PER_HOUR = 4;

export const REFERENCE_WEEKS = 4;
export const MIN_HISTORY_MS = 14 * DAY_MS;
const MIN_SAMPLES = 4;
/** The spread is never below this share of the median. */
const SPREAD_FLOOR = 0.25;
/** Silences are told only for services that write in this share of the windows. */
const WRITES_ALMOST_ALWAYS = 0.9;
/** A new level needs this many of the last LEVEL_DAYS days. */
const NEW_LEVEL_DAYS = 3;
const LEVEL_DAYS = 7;
/** Smaller changes than this leave the reference alone. */
const LEVEL_FACTOR = 1.5;
/** Added to both sides of a level ratio, so counts near zero do not explode it. */
const TOTAL_SMOOTHING = 50;
const ERROR_SMOOTHING = 20;

export interface History {
  /** Windows by local day * 96 + quarter hour of the day. Two on the hour repeated in autumn. */
  slots: Map<number, Window[]>;
  /** Per local day: windows held, and those with a log. */
  days: Map<number, { windows: number; writing: number }>;
  tz: string;
  /** Start of the oldest window, ms. */
  first: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const offsets = new Map<string, Map<number, number>>();

/** Offset of the zone at that instant, ms. Zones are whole quarter hours, so windows share it. */
function zoneOffset(ms: number, tz: string): number {
  let cache = offsets.get(tz);
  if (!cache) offsets.set(tz, (cache = new Map()));
  const quarter = Math.floor(ms / WINDOW_MS);
  let offset = cache.get(quarter);
  if (offset !== undefined) return offset;
  let format = formatters.get(tz);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    formatters.set(tz, format);
  }
  const at = quarter * WINDOW_MS;
  const parts: Record<string, number> = {};
  for (const part of format.formatToParts(at)) parts[part.type] = Number(part.value);
  offset = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute) - at;
  if (cache.size >= 50_000) cache.clear();
  cache.set(quarter, offset);
  return offset;
}

/** Local day number and quarter hour of the day. */
export function localSlot(at: Date, tz: string): { day: number; slot: number } {
  const local = at.getTime() + zoneOffset(at.getTime(), tz);
  const day = Math.floor(local / DAY_MS);
  return { day, slot: Math.floor((local - day * DAY_MS) / WINDOW_MS) };
}

/**
 * The parts of the past a judgement of the window at `at` reads: the same local
 * hour on each of the last five weeks of days (the hour of the last four weeks,
 * the last seven days, and what was usual on each of those). Half open, in ms.
 * The share of windows written also counts, and is kept apart, by local day.
 */
export function neededRanges(at: Date, tz: string): [number, number][] {
  const { day, slot } = localSlot(at, tz);
  const hourStart = Math.floor(slot / SLOTS_PER_HOUR) * HOUR_MS;
  const ranges: [number, number][] = [];
  for (let back = 0; back <= REFERENCE_WEEKS * 7 + LEVEL_DAYS; back++) {
    const local = (day - back) * DAY_MS + hourStart;
    // On the days around a clock change both offsets apply.
    for (const offset of new Set([zoneOffset(local - DAY_MS, tz), zoneOffset(local + DAY_MS, tz)])) {
      ranges.push([local - offset, local - offset + HOUR_MS]);
    }
  }
  return ranges;
}

export function emptyHistory(tz: string): History {
  return { slots: new Map(), days: new Map(), tz, first: Infinity };
}

export function addWindow(history: History, window: Window): void {
  const { day, slot } = localSlot(window.start, history.tz);
  const key = day * SLOTS_PER_DAY + slot;
  const at = history.slots.get(key);
  if (at) at.push(window);
  else history.slots.set(key, [window]);
  let counts = history.days.get(day);
  if (!counts) history.days.set(day, (counts = { windows: 0, writing: 0 }));
  counts.windows++;
  if (window.total > 0) counts.writing++;
  history.first = Math.min(history.first, window.start.getTime());
}

/** Indexes the windows by local time. They are kept, not copied: flags set later count. */
export function indexHistory(windows: Window[], tz: string): History {
  const history = emptyHistory(tz);
  for (const window of windows) addWindow(history, window);
  return history;
}

/** The windows of a local hour, by quarter. */
function hourWindows(history: History, day: number, hour: number): Window[][] {
  const from = day * SLOTS_PER_DAY + hour * SLOTS_PER_HOUR;
  return Array.from({ length: SLOTS_PER_HOUR }, (_, q) => history.slots.get(from + q) ?? []);
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function spreadOf(residuals: number[], center: number): number {
  const mad = median(residuals.map(Math.abs)) * 1.4826;
  return Math.max(mad, Math.sqrt(center), SPREAD_FLOOR * center, 1);
}

/**
 * Anomalous and incident windows are left out. Not when they are most of what
 * there is (then they are what is usual, and dropping them would drain the
 * reference), nor when too little would remain.
 */
function clean(windows: Window[], minimum: number): Window[] {
  const outside = windows.filter((w) => !w.incident);
  const kept = outside.filter((w) => !w.anomalous);
  if (kept.length >= minimum && kept.length * 2 >= outside.length) return kept;
  return outside.length >= minimum ? outside : windows;
}

interface Reference {
  /** The same hour of earlier weeks. */
  hour: Window[];
  /** Of those, the same quarter hour. */
  quarter: Window[];
  /** The hour a week before. */
  lastWeek: Window[];
  /** Each sample of the hour minus the median of its quarter. */
  residuals: (value: (w: Window) => number) => number[];
  weeks: number;
}

/**
 * With hindsight (a backtest over a short history) later weeks stand in for
 * missing earlier ones.
 */
function reference(history: History, day: number, slot: number, hindsight: boolean): Reference {
  const hourOfDay = Math.floor(slot / SLOTS_PER_HOUR);
  const found: Window[][][] = [];
  const look = (days: number) => {
    const quarters = hourWindows(history, days, hourOfDay);
    if (quarters.some((q) => q.length)) found.push(quarters);
  };
  for (let k = 1; k <= REFERENCE_WEEKS; k++) look(day - 7 * k);
  for (let k = 1; hindsight && k <= REFERENCE_WEEKS && found.length < 2; k++) look(day + 7 * k);
  const quarters = Array.from({ length: SLOTS_PER_HOUR }, (_, q) => clean(found.flatMap((week) => week[q]), 2));
  const own = slot % SLOTS_PER_HOUR;
  return {
    hour: quarters.flat(),
    quarter: quarters[own],
    lastWeek: hourWindows(history, day - 7, hourOfDay).flat().filter((w) => !w.anomalous && !w.incident),
    residuals: (value) =>
      quarters.flatMap((list) => {
        if (!list.length) return [];
        const center = median(list.map(value));
        return list.map((w) => value(w) - center);
      }),
    weeks: found.length,
  };
}

/**
 * The highest of the hour's median, the quarter's (a job always at :00 is
 * usual there) and last week's (a growing service is not held to a month ago).
 */
function usualOf(ref: Reference, value: (w: Window) => number): number {
  const hour = median(ref.hour.map(value));
  const quarter = ref.quarter.length ? median(ref.quarter.map(value)) : 0;
  // A growing service: last week is a better guess than the middle of four.
  const recent = ref.lastWeek.length ? median(ref.lastWeek.map(value)) : 0;
  return Math.max(hour, quarter, recent);
}

const total = (w: Window) => w.total;
const errorCount = (w: Window) => w.errors;

/**
 * Share of the windows of the four weeks before today that hold a log. With
 * hindsight the four weeks after count too.
 */
function writingShare(history: History, today: number, hindsight: boolean): number {
  let windows = 0;
  let writing = 0;
  const span = REFERENCE_WEEKS * 7;
  for (let day = today - span; day < (hindsight ? today + span : today); day++) {
    const counts = history.days.get(day);
    windows += counts?.windows ?? 0;
    writing += counts?.writing ?? 0;
  }
  return windows ? writing / windows : 0;
}

interface Recent {
  ratios: number[];
  values: number[];
}

const third = (list: number[]) => [...list].sort((a, b) => b - a)[NEW_LEVEL_DAYS - 1];

/** The reference raised to the level of the last days, when enough of them agree. */
function newLevel(usual: number, recent: Recent, smoothing: number): number {
  if (recent.ratios.length < NEW_LEVEL_DAYS) return usual;
  const factor = third(recent.ratios);
  if (factor < LEVEL_FACTOR) return usual;
  return Math.max(usual, Math.min((usual + smoothing) * factor - smoothing, third(recent.values)));
}

/**
 * The reference for the window starting at `at`, or null when there is not
 * enough history to judge it (under 14 days, or under 2 weeks holding this
 * hour).
 */
export function baselineAt(history: History, at: Date, hindsight = false): Baseline | null {
  if (!hindsight && at.getTime() - history.first < MIN_HISTORY_MS) return null;
  const { day, slot } = localSlot(at, history.tz);
  const ref = reference(history, day, slot, hindsight);
  if (ref.weeks < (hindsight ? 1 : 2) || ref.hour.length < MIN_SAMPLES) return null;

  let usual = usualOf(ref, total);
  let usualErrors = usualOf(ref, errorCount);
  const lower = Math.min(median(ref.hour.map(total)), ref.quarter.length ? median(ref.quarter.map(total)) : Infinity);

  // The same quarter hour on each of the last days, against what was usual then.
  const recentTotals: Recent = { ratios: [], values: [] };
  const recentErrors: Recent = { ratios: [], values: [] };
  let quietDays = 0;
  for (let back = 1; back <= LEVEL_DAYS; back++) {
    const recent = (history.slots.get((day - back) * SLOTS_PER_DAY + slot) ?? []).filter((w) => !w.incident);
    if (!recent.length) continue;
    const logs = median(recent.map(total));
    const failed = median(recent.map(errorCount));
    if (logs === 0) quietDays++;
    const then = reference(history, day - back, slot, hindsight);
    if (!then.hour.length) continue;
    recentTotals.values.push(logs);
    recentTotals.ratios.push((logs + TOTAL_SMOOTHING) / (usualOf(then, total) + TOTAL_SMOOTHING));
    recentErrors.values.push(failed);
    recentErrors.ratios.push((failed + ERROR_SMOOTHING) / (usualOf(then, errorCount) + ERROR_SMOOTHING));
  }
  const silenceTellable =
    ref.hour.every((w) => w.total > 0) && quietDays < NEW_LEVEL_DAYS && writingShare(history, day, hindsight) >= WRITES_ALMOST_ALWAYS;
  const errorRate = usualErrors / Math.max(usual, 1);
  usual = newLevel(usual, recentTotals, TOTAL_SMOOTHING);
  usualErrors = newLevel(usualErrors, recentErrors, ERROR_SMOOTHING);

  return {
    median: usual,
    spread: spreadOf(ref.residuals(total), usual),
    errorMedian: usualErrors,
    errorSpread: spreadOf(ref.residuals(errorCount), usualErrors),
    errorRate,
    silenceMedian: lower,
    samples: ref.hour.length,
    silenceTellable,
  };
}

/** baselineAt over a plain list: windows at or after `at` are ignored (senders with a clock ahead). */
export function baselineFor(history: Window[], at: Date, tz: string): Baseline | null {
  return baselineAt(indexHistory(history.filter((w) => w.start < at), tz), at);
}
