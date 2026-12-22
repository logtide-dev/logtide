/** Whether the last two windows are anomalous. */

import { baselineAt, type History } from './baseline.js';
import { WINDOW_MS, type AnomalyKind, type Baseline, type Sensitivity, type Window } from './types.js';

export interface Limits {
  /** Robust spreads above the median before counts are too high. */
  z: number;
  /** Fewer logs than this in a window are never too many. */
  minLogs: number;
  /** Same for errors. */
  minErrors: number;
  /** A silence is told only where at least this many logs are usual. */
  minSilenceMedian: number;
}

export const LIMITS: Record<Sensitivity, Limits> = {
  low: { z: 6, minLogs: 200, minErrors: 50, minSilenceMedian: 20 },
  medium: { z: 4, minLogs: 100, minErrors: 20, minSilenceMedian: 10 },
  high: { z: 3, minLogs: 50, minErrors: 10, minSilenceMedian: 10 },
};

/** When two kinds hold at once, the first one is reported. */
const PRIORITY: AnomalyKind[] = ['silent', 'errors', 'high'];

/**
 * Quiet windows (4 hours) after which the same kind counts as a new alert. A
 * service hovering around the limit is one alert, not one an hour.
 */
export const REARM_WINDOWS = 16;

/**
 * More traffic brings more errors in proportion: that is a matter for 'high',
 * not for 'errors'.
 */
function errorsTooMany(window: Window, baseline: Baseline, z: number): boolean {
  const expected = Math.max(baseline.errorMedian, baseline.errorRate * window.total);
  const spread = Math.max(baseline.errorSpread, Math.sqrt(expected), 0.25 * expected);
  return window.errors - expected > z * spread;
}

export function windowKinds(window: Window, baseline: Baseline, sensitivity: Sensitivity): AnomalyKind[] {
  const { z, minLogs, minErrors, minSilenceMedian } = LIMITS[sensitivity];
  const kinds: AnomalyKind[] = [];
  if (window.total === 0 && baseline.silenceTellable && baseline.silenceMedian >= minSilenceMedian) kinds.push('silent');
  if (window.errors >= minErrors && errorsTooMany(window, baseline, z)) kinds.push('errors');
  if (window.total >= minLogs && window.total - baseline.median > z * baseline.spread) kinds.push('high');
  return kinds;
}

/**
 * The kind both of the last two windows show, each against its own baseline.
 * Null when they are not consecutive or one cannot be judged.
 */
export function judge(current: Window[], baselines: (Baseline | null)[], sensitivity: Sensitivity): AnomalyKind | null {
  if (current.length < 2 || baselines.length !== current.length) return null;
  const [first, second] = current.slice(-2);
  const [a, b] = baselines.slice(-2);
  if (!a || !b || second.start.getTime() - first.start.getTime() !== WINDOW_MS) return null;
  const before = windowKinds(first, a, sensitivity);
  const after = windowKinds(second, b, sensitivity);
  return PRIORITY.find((kind) => before.includes(kind) && after.includes(kind)) ?? null;
}

/**
 * Judges two consecutive concluded windows against an indexed history. On an
 * anomaly the caller marks both `anomalous`, so they stay out of the
 * reference.
 */
export function evaluatePair(
  history: History,
  pair: [Window, Window],
  sensitivity: Sensitivity,
  hindsight = false,
): { kind: AnomalyKind | null; baselines: (Baseline | null)[] } {
  const baselines = pair.map((w) => baselineAt(history, w.start, hindsight));
  return { kind: judge(pair, baselines, sensitivity), baselines };
}

/** Whether an anomaly confirmed at `at` is a new alert, given the previous one of the same kind. */
export function isNewEpisode(previous: Date | null | undefined, at: Date): boolean {
  return !previous || at.getTime() - previous.getTime() > (REARM_WINDOWS + 1) * WINDOW_MS;
}

/**
 * How many windows late the logs of a sender arrive (a clock behind, a long
 * buffer), comparing the counts first read when each window closed with the
 * counts read now. 0 when they were complete. The caller judges that many
 * windows later, so a late sender is not a silent one.
 */
export function arrivalDelay(atClose: Window[], now: Window[]): number {
  const later = new Map(now.map((w) => [w.start.getTime(), w.total]));
  const delays: number[] = [];
  let newest = -Infinity;
  for (const w of now) newest = Math.max(newest, w.start.getTime());
  for (const seen of atClose) {
    const final = later.get(seen.start.getTime()) ?? 0;
    // More than a fifth of the logs came after the window had closed.
    if (final > 0 && seen.total < 0.8 * final) delays.push((newest - seen.start.getTime()) / WINDOW_MS);
  }
  return delays.length >= 2 ? Math.round(delays.reduce((a, b) => Math.min(a, b))) : 0;
}
