import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  getErrorGroupById: vi.fn(),
  getErrorGroupLogs: vi.fn(),
  getErrorGroupEvents: vi.fn(),
  getErrorGroupTrends: vi.fn(),
  getDuplicateErrorGroups: vi.fn(),
  mergeErrorGroups: vi.fn(),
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
  mergeErrorGroups: h.mergeErrorGroups,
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
  return {
    currentOrganization: writable({ id: 'org1', name: 'Org' }),
    organizationStore: writable({ currentOrganization: { id: 'org1', name: 'Org' } }),
  };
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

describe('error detail page when a section cannot be loaded', () => {
  it('shows the errors instead of no trend, no logs or a zero count', async () => {
    h.getErrorGroupById.mockResolvedValue({
      id: 'g1',
      organizationId: 'org1',
      projectId: null,
      fingerprint: 'f',
      exceptionType: 'TypeError',
      exceptionMessage: 'boom',
      language: 'nodejs',
      occurrenceCount: 3,
      firstSeen: new Date(),
      lastSeen: new Date(),
      status: 'open',
      resolvedAt: null,
      resolvedBy: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    h.getErrorGroupEvents.mockRejectedValue(new Error('down'));
    h.getErrorGroupLogs.mockRejectedValue(new Error('down'));
    h.getErrorGroupTrends.mockRejectedValue(new Error('down'));
    render(DetailPage);
    expect(await screen.findByText('Could not load the trend')).toBeInTheDocument();
    expect(await screen.findByText('Could not load the latest event')).toBeInTheDocument();
    expect(screen.queryByText('No trend data available')).toBeNull();
    expect(screen.queryByRole('tab', { name: /\(0\)/ })).toBeNull();
    await fireEvent.click(screen.getByRole('tab', { name: 'Associated logs' }));
    expect(await screen.findByText('Could not load the associated logs')).toBeInTheDocument();
    expect(screen.queryByText('No associated logs found')).toBeNull();
  });
});

describe('merging duplicate errors', () => {
  it('asks first, saying how many, into which one and that it cannot be undone', async () => {
    h.getErrorGroupById.mockResolvedValue({
      id: 'g1',
      organizationId: 'org1',
      projectId: null,
      fingerprint: 'f',
      exceptionType: 'TypeError',
      exceptionMessage: 'boom',
      language: 'nodejs',
      occurrenceCount: 3,
      firstSeen: new Date(),
      lastSeen: new Date(),
      status: 'open',
      resolvedAt: null,
      resolvedBy: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const dupe = { occurrenceCount: 2, firstSeen: new Date(), lastSeen: new Date() };
    h.getDuplicateErrorGroups.mockResolvedValue([{ id: 'g2', ...dupe }, { id: 'g3', ...dupe }]);
    render(DetailPage);
    await fireEvent.click(await screen.findByRole('button', { name: 'Merge 2' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('2 other groups are joined into this one, TypeError: boom');
    expect(dialog).toHaveTextContent('This cannot be undone.');
    expect(h.mergeErrorGroups).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Merge' }));
    await waitFor(() => expect(h.mergeErrorGroups).toHaveBeenCalledWith('g1', ['g2', 'g3'], expect.anything()));
  });
});
