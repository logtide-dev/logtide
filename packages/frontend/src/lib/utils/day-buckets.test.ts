import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));

import { displayPreferences } from '$lib/stores/display-preferences';
import { formatDay, viewerTimeZone } from './day-buckets';

beforeEach(() => displayPreferences.set({ hour12: false, timeZone: null }));

describe('viewerTimeZone', () => {
  it('sends the chosen zone', () => {
    displayPreferences.set({ hour12: false, timeZone: 'Asia/Kathmandu' });
    expect(viewerTimeZone()).toBe('Asia/Kathmandu');
  });

  it('sends the browser zone for the browser default and for a name nothing knows', () => {
    const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
    for (const timeZone of [null, 'browser', 'Not/AZone']) {
      displayPreferences.set({ hour12: false, timeZone });
      expect(viewerTimeZone()).toBe(own);
    }
  });
});

describe('viewerTimeZone on a browser that reports no usable zone', () => {
  it('asks for UTC days rather than a name the server would refuse', () => {
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions');
    spy.mockReturnValue({ timeZone: 'Etc/Unknown' } as Intl.ResolvedDateTimeFormatOptions);
    expect(viewerTimeZone()).toBe('UTC');
    spy.mockRestore();
  });
});

describe('formatDay', () => {
  it('names a day by the zone it was cut in, not by the display zone', () => {
    displayPreferences.set({ hour12: false, timeZone: 'America/New_York' });
    // A UTC day, and the Kolkata day that starts the evening before in UTC.
    expect(formatDay('2026-03-29T00:00:00.000Z', 'UTC')).toContain('Mar 29');
    expect(formatDay('2026-03-28T18:30:00.000Z', 'Asia/Kolkata')).toContain('Mar 29');
  });
});
