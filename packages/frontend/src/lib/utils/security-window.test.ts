import { describe, it, expect } from 'vitest';
import { groupsByUtcDay, toSecurityWindow, utcDayLabel, windowBounds, windowSpanMs } from './security-window';
import { displayPreferences } from '$lib/stores/display-preferences';

const custom = { kind: 'custom' as const, from: '2026-08-01T00:00:00.000Z', to: '2026-09-10T00:00:00.000Z' };

describe('security window', () => {
  it('keeps the preset the user chose', () => {
    expect(toSecurityWindow({ kind: 'preset', preset: '6h' })).toEqual({ timeRange: '6h' });
  });

  it('keeps a window chosen by hand, however long', () => {
    expect(toSecurityWindow(custom)).toEqual({ from: custom.from, to: custom.to });
    expect(windowSpanMs(toSecurityWindow(custom))).toBe(40 * 86_400_000);
  });

  it('names the day of a long window by its UTC date, also west of UTC', () => {
    displayPreferences.set({ hour12: false, timeZone: 'America/Los_Angeles' });
    expect(utcDayLabel('2026-10-21T00:00:00.000Z')).toBe('Oct 21');
    expect([groupsByUtcDay(7 * 86_400_000), groupsByUtcDay(30 * 86_400_000)]).toEqual([false, true]);
  });

  it('turns a preset into instants', () => {
    expect(windowBounds({ timeRange: '24h' }, new Date('2026-08-02T00:00:00.000Z'))).toEqual({
      from: '2026-08-01T00:00:00.000Z',
      to: '2026-08-02T00:00:00.000Z',
    });
  });
});
