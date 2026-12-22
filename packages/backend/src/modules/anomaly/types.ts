/** Windowed counts and what can be said about them. Logs today, metrics and spans later. */

export const WINDOW_MS = 15 * 60 * 1000;

export type AnomalyKind = 'high' | 'errors' | 'silent';

export type Sensitivity = 'low' | 'medium' | 'high';

export interface Window {
  /** Start of the window, a multiple of WINDOW_MS since the epoch. */
  start: Date;
  total: number;
  errors: number;
  /** Already judged anomalous: kept out of the reference. */
  anomalous?: boolean;
  /** Inside an incident: kept out of the reference and of the current level. */
  incident?: boolean;
}

export interface Baseline {
  median: number;
  spread: number;
  errorMedian: number;
  errorSpread: number;
  /** Errors per log in the reference: more traffic brings more errors. */
  errorRate: number;
  /** Windows the medians come from. */
  samples: number;
  /** What a silence is measured against: the lower of the two medians. */
  silenceMedian: number;
  /** This service always wrote at this hour, and did not stop doing so days ago. */
  silenceTellable: boolean;
}

export interface Episode {
  kind: AnomalyKind;
  /** Start of the second of the two windows that confirmed it. */
  at: Date;
}
