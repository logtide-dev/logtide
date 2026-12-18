export const MIN_BAR_WIDTH_PERCENT = 0.5;

export interface BarGeometry {
  leftPct: number;
  widthPct: number;
  /** False when the span lies entirely outside the zoom window. */
  visible: boolean;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/**
 * Position of a bar in percent of the zoom window. `start` and `end` are epoch
 * ms, `win` holds offsets in ms from `traceStart`. The result is always inside
 * 0-100, at least MIN_BAR_WIDTH_PERCENT wide, and finite for any input.
 */
export function barGeometry(
  start: number,
  end: number,
  win: { from: number; to: number },
  traceStart: number
): BarGeometry {
  const span = win.to - win.from;
  if (![start, end, win.from, win.to, traceStart].every(Number.isFinite)) {
    return { leftPct: 0, widthPct: MIN_BAR_WIDTH_PERCENT, visible: false };
  }
  const s = start - traceStart;
  const e = Math.max(end - traceStart, s);
  if (span <= 0) {
    return { leftPct: 0, widthPct: MIN_BAR_WIDTH_PERCENT, visible: true };
  }
  const visible = e >= win.from && s <= win.to;
  const left = clamp(((s - win.from) / span) * 100, 0, 100);
  const right = clamp(((e - win.from) / span) * 100, 0, 100);
  const widthPct = Math.min(Math.max(right - left, MIN_BAR_WIDTH_PERCENT), 100);
  const leftPct = Math.min(left, 100 - widthPct);
  return { leftPct, widthPct, visible };
}
