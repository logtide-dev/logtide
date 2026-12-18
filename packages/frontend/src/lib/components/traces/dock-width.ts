export const DOCK_WIDTH = { default: 380, min: 320 } as const;
const STORAGE_KEY = 'logtide_trace_dock_width';
/** Room the trace keeps next to the panel. */
const MIN_TRACE_WIDTH = 360;

export function clampDockWidth(width: number, available: number): number {
  const max = available > 0 ? Math.max(DOCK_WIDTH.min, available - MIN_TRACE_WIDTH) : DOCK_WIDTH.default;
  return Math.round(Math.min(max, Math.max(DOCK_WIDTH.min, width)));
}

export function readDockWidth(): number {
  try {
    const saved = Number.parseInt(localStorage.getItem(STORAGE_KEY) ?? '', 10);
    return Number.isFinite(saved) && saved >= DOCK_WIDTH.min ? saved : DOCK_WIDTH.default;
  } catch {
    return DOCK_WIDTH.default;
  }
}

export function saveDockWidth(width: number): void {
  try {
    localStorage.setItem(STORAGE_KEY, String(width));
  } catch {
    // blocked or full storage: the width still applies to this page
  }
}
