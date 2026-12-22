import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/svelte';

vi.mock('$app/environment', () => ({ browser: true }));

import { displayPreferences } from '$lib/stores/display-preferences';
import DayZoneNote from './DayZoneNote.svelte';

const choose = (timeZone: string) => displayPreferences.set({ hour12: false, timeZone });
beforeEach(() => choose('Asia/Kathmandu'));

describe('DayZoneNote', () => {
  it('names the zone of the days', () => {
    render(DayZoneNote, { zone: 'Asia/Kathmandu' });
    expect(screen.getByTestId('day-zone').textContent?.trim()).toBe('Days in Asia/Kathmandu');
  });

  it('says that UTC days are not those of the viewer', () => {
    render(DayZoneNote, { zone: 'UTC' });
    expect(screen.getByTestId('day-zone').textContent?.trim()).toBe('Days in UTC, not in Asia/Kathmandu');
  });

  it('just says UTC to a viewer whose days are the UTC ones', () => {
    choose('UTC');
    render(DayZoneNote, { zone: 'UTC' });
    expect(screen.getByTestId('day-zone').textContent?.trim()).toBe('Days in UTC');
  });

  it('is nothing for a chart that is not daily', () => {
    render(DayZoneNote, { zone: null });
    expect(screen.queryByTestId('day-zone')).toBeNull();
  });
});
