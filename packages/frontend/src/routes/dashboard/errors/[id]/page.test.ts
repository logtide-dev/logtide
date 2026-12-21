import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  getErrorGroupById: vi.fn(),
  getErrorGroupLogs: vi.fn(),
  getErrorGroupEvents: vi.fn(),
  getErrorGroupTrends: vi.fn(),
  getDuplicateErrorGroups: vi.fn(),
  listCapabilities: vi.fn(),
  getAuthConfig: vi.fn(),
}));

vi.mock('$lib/api/capabilities', () => ({ listCapabilities: h.listCapabilities }));
vi.mock('$lib/api/auth', () => ({ authAPI: { getAuthConfig: h.getAuthConfig } }));
vi.mock('$lib/api/exceptions', async (orig) => ({
  ...(await orig<typeof import('$lib/api/exceptions')>()),
  getErrorGroupById: h.getErrorGroupById,
  getErrorGroupLogs: h.getErrorGroupLogs,
  getErrorGroupEvents: h.getErrorGroupEvents,
  getErrorGroupTrends: h.getErrorGroupTrends,
  getDuplicateErrorGroups: h.getDuplicateErrorGroups,
}));
vi.mock('$lib/api/organizations', () => ({
  organizationsAPI: { createUpgradeHandoff: vi.fn(), getOrganizationMembers: vi.fn().mockResolvedValue({ members: [] }) },
}));
vi.mock('$lib/api/api-keys', () => ({ apiKeysAPI: { list: vi.fn().mockResolvedValue({ apiKeys: [] }) } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/components/app/ScopeBar.svelte', async () => ({
  default: (await import('../../../../test-stubs/ScopeBar.stub.svelte')).default,
}));
vi.mock('$lib/stores/organization', async () => {
  const { writable } = await import('svelte/store');
  return { currentOrganization: writable({ id: 'org1', name: 'Org' }) };
});

import { page } from '$app/state';
import { capabilitiesStore } from '$lib/stores/capabilities';
import DetailPage from './+page.svelte';

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  capabilitiesStore.reset();
  (page as { params: Record<string, string>; url: URL }).params = { id: 'g1' };
  (page as { url: URL }).url = new URL('http://localhost/dashboard/errors/g1');
  h.getAuthConfig.mockResolvedValue({});
  h.listCapabilities.mockResolvedValue({ 'errors.enabled': { kind: 'boolean', enabled: true } });
  // Not found keeps the fixture small: the header with the refresh control is what is under test.
  h.getErrorGroupById.mockResolvedValue(null);
  h.getErrorGroupTrends.mockResolvedValue({ trends: {} });
  h.getErrorGroupEvents.mockResolvedValue({ events: [], hasOlder: false, hasNewer: false });
  h.getErrorGroupLogs.mockResolvedValue({ logs: [], total: 0 });
  h.getDuplicateErrorGroups.mockResolvedValue([]);
});

describe('error detail page', () => {
  it('is off by default and the button reloads the error', async () => {
    render(DetailPage);
    await waitFor(() => expect(h.getErrorGroupById).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('refresh-interval')).toBeNull();
    await fireEvent.click(await screen.findByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(h.getErrorGroupById).toHaveBeenCalledTimes(2));
  });

  it('uses the interval the user chose before', async () => {
    localStorage.setItem('logtide:auto-refresh:error-detail', '10000');
    render(DetailPage);
    await waitFor(() => expect(h.getErrorGroupById).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('refresh-interval')).toHaveTextContent('10s');
  });
});
