import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  listCapabilities: vi.fn(),
  getAuthConfig: vi.fn(),
  getErrorGroups: vi.fn(),
  getErrorGroupTrends: vi.fn(),
  getProjects: vi.fn(),
}));

vi.mock('$lib/api/capabilities', () => ({ listCapabilities: h.listCapabilities }));
vi.mock('$lib/api/auth', () => ({ authAPI: { getAuthConfig: h.getAuthConfig } }));
vi.mock('$lib/api/exceptions', () => ({
  getErrorGroups: h.getErrorGroups,
  getErrorGroupTrends: h.getErrorGroupTrends,
  bulkUpdateErrorGroups: vi.fn(),
}));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: h.getProjects } }));
vi.mock('$lib/api/organizations', () => ({
  organizationsAPI: { createUpgradeHandoff: vi.fn(), getOrganizationMembers: vi.fn().mockResolvedValue([]) },
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/stores/organization', async () => {
  const { writable } = await import('svelte/store');
  return { currentOrganization: writable({ id: 'org1', name: 'Org' }) };
});

import { capabilitiesStore } from '$lib/stores/capabilities';
import ErrorsPage from './+page.svelte';

beforeEach(() => {
  vi.clearAllMocks();
  capabilitiesStore.reset();
  h.getAuthConfig.mockResolvedValue({});
  h.getProjects.mockResolvedValue([]);
  h.getErrorGroups.mockResolvedValue({ groups: [], total: 0 });
  h.getErrorGroupTrends.mockResolvedValue({ trends: {} });
});

describe('errors page', () => {
  it('renders the locked panel and skips its requests when errors.enabled is off', async () => {
    h.listCapabilities.mockResolvedValue({ 'errors.enabled': { kind: 'boolean', enabled: false } });
    render(ErrorsPage);
    expect(await screen.findByTestId('feature-locked')).toBeInTheDocument();
    expect(screen.getByText('Error tracking is not included in this plan')).toBeInTheDocument();
    expect(h.getErrorGroups).not.toHaveBeenCalled();
    expect(h.getProjects).not.toHaveBeenCalled();
  });

  it('renders normally when errors.enabled is on', async () => {
    h.listCapabilities.mockResolvedValue({ 'errors.enabled': { kind: 'boolean', enabled: true } });
    render(ErrorsPage);
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull());
    expect(screen.queryByTestId('feature-locked')).toBeNull();
  });
});
