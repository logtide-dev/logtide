import { estimatedFlag } from '../../traces/estimated.js';
import type { OperationRow } from '../../traces/service.js';

/** Rows compare_periods returns. */
export const MAX_COMPARE_ROWS = 50;

export interface Delta {
  baseline: number | null;
  current: number | null;
  /** current minus baseline, null when either side is missing. */
  absolute: number | null;
  /** Change relative to the baseline, in percent; null without a baseline or when it is 0. */
  percent: number | null;
}

export interface CompareRow {
  service: string;
  operation: string;
  count: Delta;
  errorRate: Delta;
  p50Ms: Delta;
  p95Ms: Delta;
  /** Present when the counts of either window include sampled spans. */
  estimated?: true;
}

export interface CompareWindow {
  from: string;
  to: string;
}

const round = (n: number, digits: number) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

function delta(baseline: number | undefined, current: number | undefined): Delta {
  const b = baseline ?? null;
  const c = current ?? null;
  if (b === null || c === null) return { baseline: b, current: c, absolute: null, percent: null };
  return {
    baseline: b,
    current: c,
    absolute: round(c - b, 6),
    percent: b === 0 ? null : round(((c - b) / b) * 100, 2),
  };
}

/** Joins the operations of two windows on (service, operation); the busiest first. */
export function comparePeriods(
  current: OperationRow[],
  baseline: OperationRow[],
  currentWindow: { from: Date; to: Date },
  baselineWindow: { from: Date; to: Date },
): { current: CompareWindow; baseline: CompareWindow; rows: CompareRow[] } {
  const key = (r: { service: string; operation: string }) => JSON.stringify([r.service, r.operation]);
  const cur = new Map(current.map((r) => [key(r), r]));
  const bas = new Map(baseline.map((r) => [key(r), r]));
  const keys = new Set([...cur.keys(), ...bas.keys()]);

  const rows = [...keys].map((k) => {
    const c = cur.get(k);
    const b = bas.get(k);
    const id = (c ?? b)!;
    const row: CompareRow = {
      service: id.service,
      operation: id.operation,
      count: delta(b && Math.round(b.count), c && Math.round(c.count)),
      errorRate: delta(b?.errorRate, c?.errorRate),
      p50Ms: delta(b?.p50Ms, c?.p50Ms),
      p95Ms: delta(b?.p95Ms, c?.p95Ms),
      ...estimatedFlag(c?.estimated === true || b?.estimated === true),
    };
    return { row, weight: Math.max(c?.count ?? 0, b?.count ?? 0) };
  });

  rows.sort(
    (a, b) =>
      b.weight - a.weight ||
      a.row.service.localeCompare(b.row.service) ||
      a.row.operation.localeCompare(b.row.operation),
  );

  const window = (w: { from: Date; to: Date }): CompareWindow => ({ from: w.from.toISOString(), to: w.to.toISOString() });
  return {
    current: window(currentWindow),
    baseline: window(baselineWindow),
    rows: rows.slice(0, MAX_COMPARE_ROWS).map((r) => r.row),
  };
}
