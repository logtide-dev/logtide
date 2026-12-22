/** What a detector would have said about the stored history of a service. */

import { addWindow, baselineAt, emptyHistory, indexHistory, MIN_HISTORY_MS } from './baseline.js';
import { isNewEpisode, judge, LIMITS, windowKinds } from './evaluate.js';
import { WINDOW_MS, type AnomalyKind, type Episode, type Sensitivity, type Window } from './types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** A service is proposed with at most one alert in this many days. */
const DAYS_PER_ALLOWED_ALERT = 28;
/**
 * Single windows out of line also count: two in a row are an alert, and how
 * often that happens shows in the single ones long before 35 days hold enough
 * pairs to tell. Above this many expected pairs in 28 days it is too irregular.
 */
const MAX_EXPECTED_ALERTS = 0.5;

export interface Backtest {
  /** At least 14 days of history. Under that nothing else means anything. */
  enough: boolean;
  alerts: number;
  episodes: Episode[];
  /** Start of the windows found anomalous, to be kept out of the reference. */
  anomalous: Date[];
  evaluatedDays: number;
  /** More alerts than one in 28 days: "too irregular". */
  irregular: boolean;
  /** Share of the judged windows where a silence would have been noticed. */
  silenceCoverage: number;
}

/**
 * Replays the history oldest first, as the detector would have run. Days with
 * too little before them are compared with the weeks after, so 14 days can
 * already be judged.
 */
export function backtest(history: Window[], sensitivity: Sensitivity, tz: string): Backtest {
  const windows = [...history]
    .sort((a, b) => a.start.getTime() - b.start.getTime())
    .map((w) => ({ ...w, anomalous: false }));
  const empty: Backtest = { enough: false, alerts: 0, episodes: [], anomalous: [], evaluatedDays: 0, irregular: false, silenceCoverage: 0 };
  if (!windows.length) return empty;
  const first = windows[0].start.getTime();
  const last = windows[windows.length - 1].start.getTime() + WINDOW_MS;
  if (last - first < MIN_HISTORY_MS) return empty;

  const all = indexHistory(windows, tz);
  // Causal part: only what was there before the window.
  const past = emptyHistory(tz);
  const episodes: Episode[] = [];
  const latest: Partial<Record<AnomalyKind, Date>> = {};
  let previous: { window: Window; baseline: ReturnType<typeof baselineAt> } | null = null;
  let judged = 0;
  let silence = 0;
  let outOfLine = 0;
  for (const window of windows) {
    const hindsight = window.start.getTime() - first < MIN_HISTORY_MS;
    addWindow(past, window);
    const baseline = baselineAt(hindsight ? all : past, window.start, hindsight);
    if (baseline) {
      judged++;
      if (baseline.silenceTellable && baseline.silenceMedian >= LIMITS[sensitivity].minSilenceMedian) silence++;
      if (!window.incident && windowKinds(window, baseline, sensitivity).some((k) => k !== 'silent')) outOfLine++;
    }
    const kind = previous ? judge([previous.window, window], [previous.baseline, baseline], sensitivity) : null;
    if (kind) {
      previous!.window.anomalous = true;
      window.anomalous = true;
      if (!window.incident) {
        if (isNewEpisode(latest[kind], window.start)) episodes.push({ kind, at: window.start });
        latest[kind] = window.start;
      }
    }
    previous = { window, baseline };
  }

  const evaluatedDays = (judged * WINDOW_MS) / DAY_MS;
  const expected = judged ? (outOfLine / judged) ** 2 * ((DAYS_PER_ALLOWED_ALERT * DAY_MS) / WINDOW_MS) : 0;
  return {
    enough: true,
    alerts: episodes.length,
    episodes,
    anomalous: windows.filter((w) => w.anomalous).map((w) => w.start),
    evaluatedDays,
    irregular: episodes.length > Math.floor(evaluatedDays / DAYS_PER_ALLOWED_ALERT) || expected > MAX_EXPECTED_ALERTS,
    silenceCoverage: judged ? silence / judged : 0,
  };
}
