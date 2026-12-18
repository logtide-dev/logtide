/**
 * Durations as kept by the hourly span totals: the leading 6 bits of the whole
 * milliseconds. Below 64 ms a duration is kept as it is; above, spans share a
 * quantum at most 1/32 of their duration wide, so its midpoint is off by at
 * most 1.6 percent.
 */

/** A read over a longer range may use the hourly span totals. */
export const SPAN_TOTALS_MIN_RANGE_MS = 6 * 3_600_000;

const LEADING_BITS = 6;

/** Width of the quantum that starts at `quantum`: 1 below 64, then doubling with every power of two. */
export function quantumWidth(quantum: number): number {
  return quantum < 2 ** LEADING_BITS ? 1 : 2 ** (Math.floor(Math.log2(quantum)) - LEADING_BITS + 1);
}

/** The start of the quantum a duration falls in; never negative. */
export function durationQuantum(durationMs: number): number {
  const ms = Math.max(0, Math.floor(durationMs));
  const width = quantumWidth(ms);
  return Math.floor(ms / width) * width;
}

/** The duration that stands for the spans of a quantum: its midpoint, over whole milliseconds. */
export function quantumValue(quantum: number): number {
  return quantum + (quantumWidth(quantum) - 1) / 2;
}

/**
 * Percentiles of `quanta` (stored spans per quantum, in any order, repeated
 * quanta allowed) with the rank rule of percentile_cont: linear interpolation
 * at `p * (n - 1)`, every span at the value of its quantum. Null without spans.
 */
export function quantilesOfQuanta(quanta: Iterable<readonly [quantum: number, n: number]>, ps: readonly number[]): number[] | null {
  const counts = new Map<number, number>();
  let total = 0;
  for (const [quantum, n] of quanta) {
    counts.set(quantum, (counts.get(quantum) ?? 0) + n);
    total += n;
  }
  if (total === 0) return null;
  const sorted = [...counts].filter(([, n]) => n > 0).sort((a, b) => a[0] - b[0]);
  const at = (rank: number): number => {
    let seen = 0;
    for (const [quantum, n] of sorted) {
      seen += n;
      if (rank < seen) return quantumValue(quantum);
    }
    return quantumValue(sorted[sorted.length - 1][0]);
  };
  return ps.map((p) => {
    const rank = p * (total - 1);
    const low = at(Math.floor(rank));
    return low + (at(Math.ceil(rank)) - low) * (rank - Math.floor(rank));
  });
}
