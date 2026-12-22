import { timeRangePresetToMs } from '@logtide/shared';
import { formatTimestamp } from '$lib/utils/datetime';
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

// The dashboard API groups windows longer than two weeks by UTC day, so a day
// is named by its UTC date: in the reader's zone, west of UTC it would read as
// the day before. To be replaced when the API groups by the reader's days.
export function groupsByUtcDay(spanMs: number): boolean {
  return spanMs > 14 * 86_400_000;
}

export const DAY_ZONE_LABEL = 'Days in UTC';

export function utcDayLabel(start: string | Date): string {
  return formatTimestamp(start, { dateOnly: true, prefs: { hour12: false, timeZone: 'UTC' } });
}
