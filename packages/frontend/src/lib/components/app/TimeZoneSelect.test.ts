import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import TimeZoneSelect from './TimeZoneSelect.svelte';
import { browserTimeZone, matchesZone } from '$lib/utils/time-zones';

describe('matchesZone', () => {
  it('matches on city, name and offset', () => {
    expect(matchesZone('new york', 'America/New_York', 'UTC-5')).toBe(true);
    expect(matchesZone('europe', 'Europe/Rome', 'UTC+1')).toBe(true);
    for (const q of ['+1', '+01:00', 'utc+1']) expect(matchesZone(q, 'Europe/Rome', 'UTC+1')).toBe(true);
    expect(matchesZone('+1', 'Asia/Tokyo', 'UTC+9')).toBe(false);
    expect(matchesZone('+5:30', 'Asia/Kolkata', 'UTC+5:30')).toBe(true);
  });
});

describe('renamed zones', () => {
  it('are found by their name of today and by the old one', () => {
    for (const q of ['kolkata', 'Kol', 'calcutta']) expect(matchesZone(q, 'Asia/Calcutta', 'UTC+5:30')).toBe(true);
    expect(matchesZone('kyiv', 'Europe/Kiev', 'UTC+2')).toBe(true);
  });
});

describe('TimeZoneSelect', () => {
  // The real list has some 400 names: too slow for role queries in jsdom.
  beforeEach(() => {
    vi.spyOn(Intl as unknown as { supportedValuesOf: (k: string) => string[] }, 'supportedValuesOf').mockReturnValue([
      'Europe/Rome',
      'Asia/Tokyo',
      'America/New_York',
    ]);
  });

  it('offers the browser zone first, searches and picks', async () => {
    const onValueChange = vi.fn();
    render(TimeZoneSelect, {
      props: { value: '__b', browserValue: '__b', onValueChange, 'aria-label': 'Time zone' },
    });
    await fireEvent.click(screen.getByRole('combobox', { name: 'Time zone' }));
    const names = () => screen.getAllByRole('option').map((o) => o.textContent ?? '');
    expect(names()[0]).toContain('Browser default');
    expect(names()[1]).toContain(browserTimeZone());

    await fireEvent.input(screen.getByPlaceholderText(/Search by city/), { target: { value: 'tokyo' } });
    await fireEvent.click(screen.getByRole('option', { name: /Asia\/Tokyo/ }));
    expect(onValueChange).toHaveBeenCalledWith('Asia/Tokyo');
  });
});
