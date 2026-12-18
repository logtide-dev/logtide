import type { CompareRow } from '$lib/utils/trace-compare';
import { formatDuration } from '../format';

export interface CompareFilters {
  changedOnly: boolean;
  errorsOnly: boolean;
}

/**
 * Rows are depth first, so the ancestors of a row are the nearest earlier rows of smaller depth.
 * A matching row keeps them visible. Linear: marking an ancestor stops at the first one already kept.
 */
export function filterCompareRows(rows: CompareRow[], filters: CompareFilters): CompareRow[] {
  if (!filters.changedOnly && !filters.errorsOnly) return rows;
  const keep = new Array<boolean>(rows.length).fill(false);
  const path: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    path.length = Math.min(path.length, row.depth);
    path[row.depth] = i;
    const matches =
      (!filters.changedOnly || row.changed) && (!filters.errorsOnly || !!row.a?.error || !!row.b?.error);
    if (!matches) continue;
    keep[i] = true;
    for (let d = Math.min(row.depth, path.length) - 1; d >= 0; d--) {
      if (keep[path[d]]) break;
      keep[path[d]] = true;
    }
  }
  return rows.filter((_, i) => keep[i]);
}

/** Signed duration change: `+12ms`, `-1.5s`. A non-zero change under a millisecond reads `+<1ms`, never 0. */
export function formatDelta(ms: number): string {
  if (!Number.isFinite(ms) || ms === 0) return '0ms';
  const sign = ms > 0 ? '+' : '-';
  const abs = Math.abs(ms);
  if (abs < 1) return `${sign}<1ms`;
  if (abs < 1000) return `${sign}${Math.round(abs).toLocaleString('en-US')}ms`;
  return `${sign}${formatDuration(abs)}`;
}

const MIN_BAR_PERCENT = 0.6;

/** Left and width in percent of the lane, on the scale both traces share. */
export function barGeometry(
  side: { offsetMs: number; durationMs: number },
  scaleMs: number
): { left: number; width: number } {
  if (!(scaleMs > 0)) return { left: 0, width: 100 };
  const left = Math.min(100 - MIN_BAR_PERCENT, Math.max(0, (side.offsetMs / scaleMs) * 100));
  const width = Math.max(MIN_BAR_PERCENT, Math.min(100 - left, (side.durationMs / scaleMs) * 100));
  return { left, width };
}
