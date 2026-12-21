import { describe, it, expect } from 'vitest';
import { rowsFromMonitors, componentsPayload } from './status-page-form';
import type { Monitor } from '$lib/api/monitoring';

const m = (over: Partial<Monitor>): Monitor =>
  ({
    id: 'm1',
    name: 'API',
    displayName: null,
    groupName: null,
    displayOrder: 0,
    createdAt: '2026-01-01T00:00:00Z',
    ...over,
  }) as Monitor;

describe('component rows', () => {
  it('shows a monitor by default and keeps a hidden one hidden', () => {
    const rows = rowsFromMonitors([m({ id: 'a' }), m({ id: 'b', showOnStatusPage: false, displayOrder: 1 })]);
    expect(rows.map((r) => r.showOnStatusPage)).toEqual([true, false]);
  });

  it('sends the toggle in the payload', () => {
    const rows = rowsFromMonitors([m({ id: 'a', showOnStatusPage: false })]);
    expect(componentsPayload(rows)[0]).toMatchObject({ monitorId: 'a', showOnStatusPage: false });
  });
});

import { needsPasswordFirst, validateStatusPagePassword } from './status-page-form';

describe('status page password', () => {
  it('requires at least 8 characters', () => {
    expect(validateStatusPagePassword('1234567')).toMatch(/at least 8/);
    expect(validateStatusPagePassword('12345678')).toBeNull();
  });

  it('password mode waits for a password unless one is already stored', () => {
    expect(needsPasswordFirst('password', { statusPageVisibility: 'public' }, '')).toBe(true);
    expect(needsPasswordFirst('password', { statusPageVisibility: 'password' }, '')).toBe(true);
    expect(
      needsPasswordFirst('password', { statusPageVisibility: 'password', statusPagePasswordSet: true }, '')
    ).toBe(false);
    expect(needsPasswordFirst('password', { statusPageVisibility: 'public' }, 'longenough')).toBe(false);
    expect(needsPasswordFirst('public', { statusPageVisibility: 'disabled' }, '')).toBe(false);
  });
});
