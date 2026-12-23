import { timeRangePresetToMs } from '@logtide/shared';
import type { TimeRangeValue } from '$lib/stores/scope';
import type { SecurityWindow } from '$lib/api/siem';

/** What the security APIs are asked for the range of the scope bar. */
export function toSecurityWindow(range: TimeRangeValue): SecurityWindow {
  return range.kind === 'preset' ? { timeRange: range.preset } : { from: range.from, to: range.to };
}

/** The instants of a window, for requests that only take `from` and `to`. */
export function windowBounds(window: SecurityWindow, now: Date = new Date()): { from: string; to: string } {
  if ('from' in window) return window;
  return {
    from: new Date(now.getTime() - timeRangePresetToMs(window.timeRange)).toISOString(),
    to: now.toISOString(),
  };
}

export function windowSpanMs(window: SecurityWindow): number {
  if ('timeRange' in window) return timeRangePresetToMs(window.timeRange);
  return new Date(window.to).getTime() - new Date(window.from).getTime();
}
