// Daily charts: which zone to ask the server for, and how to name the days it
// answers with. A day is always named in the zone it was cut in (the answer's
// dayZone), whatever the clock preference shows elsewhere.

import { displayPreferences, resolveTimeZone } from '$lib/stores/display-preferences';
import { formatTimestamp, getBrowserTimezone } from '$lib/utils/datetime';

export function viewerTimeZone(): string {
  const chosen = resolveTimeZone(displayPreferences.get().timeZone);
  if (chosen) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: chosen });
      return chosen;
    } catch {
      // A name this browser does not know is shown in the browser zone.
    }
  }
  return getBrowserTimezone();
}

export function formatDay(time: string | number | Date, dayZone: string): string {
  return formatTimestamp(time, {
    dateOnly: true,
    prefs: { hour12: displayPreferences.get().hour12, timeZone: dayZone },
  });
}
