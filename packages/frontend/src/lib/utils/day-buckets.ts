// Daily charts: which zone to ask the server for, and how to name the days it
// answers with. A day is always named in the zone it was cut in (the answer's
// dayZone), whatever the clock preference shows elsewhere.

import { isValidTimeZone } from '@logtide/shared';
import { displayPreferences, resolveTimeZone } from '$lib/stores/display-preferences';
import { formatTimestamp, getBrowserTimezone, getDisplayZoneLabel } from '$lib/utils/datetime';

/** The chosen zone, else the browser's, else UTC: always a name the server takes. */
export function viewerTimeZone(): string {
  const chosen = resolveTimeZone(displayPreferences.get().timeZone);
  return [chosen, getBrowserTimezone()].find((zone) => zone && isValidTimeZone(zone)) ?? 'UTC';
}

export function formatDay(time: string | number | Date, dayZone: string): string {
  return formatTimestamp(time, {
    dateOnly: true,
    prefs: { hour12: displayPreferences.get().hour12, timeZone: dayZone },
  });
}

/** True for a zone whose days are the UTC ones all year. */
export function isUtcDayZone(zone: string): boolean {
  const year = new Date().getUTCFullYear();
  return [0, 6].every((month) => getDisplayZoneLabel(new Date(Date.UTC(year, month, 1)), { hour12: false, timeZone: zone }) === 'UTC');
}

/** A day's label, saying so when the day is only a part of one. */
export function dayLabel(time: string | number | Date, dayZone: string, partial?: boolean): string {
  return partial ? `${formatDay(time, dayZone)} (partial)` : formatDay(time, dayZone);
}
