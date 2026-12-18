/** Spans of the same operation the hour before a trace that a rank needs to mean anything. */
export const MIN_RANK_SAMPLES = 10;

const HOUR_MS = 60 * 60 * 1000;

export interface RankCounts {
  below: number;
  equal: number;
  total: number;
}

/** Share of the sample below the duration plus half of the ties, 0 to 1; null when the sample is too small or the counts do not add up. */
export function percentileRank(r: RankCounts): number | null {
  const { below, equal, total } = r;
  if (![below, equal, total].every((n) => Number.isFinite(n) && n >= 0)) return null;
  if (total < MIN_RANK_SAMPLES || below + equal > total) return null;
  return (below + equal / 2) / total;
}

/** Whole percent of a rank, never 0 or 100: a measured rank is neither the fastest nor the slowest possible. */
export function rankPercent(rank: number): number {
  // The nudge keeps 0.29 * 100 = 28.999999999999996 on 29.
  return Math.min(99, Math.max(1, Math.floor(rank * 100 + 1e-9)));
}

/** "p93 of 1,240 in the last hour"; slow from p95. Null when there is nothing to say. */
export function rankLabel(r: RankCounts): { text: string; slow: boolean } | null {
  const rank = percentileRank(r);
  if (rank === null) return null;
  const percent = rankPercent(rank);
  return { text: `p${percent} of ${r.total.toLocaleString('en-US')} in the last hour`, slow: percent >= 95 };
}

/** The hour before a trace starts, ending 1 ms earlier so the trace never counts itself. Null for an invalid date. */
export function rankWindow(traceStartIso: string): { from: string; to: string } | null {
  const start = Date.parse(traceStartIso);
  if (!Number.isFinite(start)) return null;
  return { from: new Date(start - HOUR_MS).toISOString(), to: new Date(start - 1).toISOString() };
}
