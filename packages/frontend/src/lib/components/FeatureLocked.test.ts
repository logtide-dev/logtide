import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ getAuthConfig: vi.fn() }));
vi.mock('$lib/api/auth', () => ({ authAPI: { getAuthConfig: h.getAuthConfig } }));
vi.mock('$lib/api/organizations', () => ({ organizationsAPI: { createUpgradeHandoff: vi.fn() } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/stores/organization', async () => {
  const { writable } = await import('svelte/store');
  return { currentOrganization: writable({ id: 'org1', name: 'Org', role: 'owner' }) };
});

import FeatureLocked from './FeatureLocked.svelte';

beforeEach(() => {
  h.getAuthConfig.mockReset();
  h.getAuthConfig.mockResolvedValue({ upgradeEnabled: true });
});

describe('FeatureLocked', () => {
  it('renders the heading and the data-kept line', async () => {
    render(FeatureLocked, { feature: 'Error tracking', canManage: true });
    expect(screen.getByTestId('feature-locked')).toBeInTheDocument();
    expect(screen.getByText('Error tracking is not included in this plan')).toBeInTheDocument();
    expect(
      screen.getByText('Your data keeps being collected, so the history is there when the plan changes.')
    ).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Upgrade' })).toBeInTheDocument());
  });

  it('shows the upgrade button to owners and admins when upgrades are enabled', async () => {
    render(FeatureLocked, { feature: 'Sessions', canManage: true });
    expect(await screen.findByRole('button', { name: 'Upgrade' })).toBeInTheDocument();
  });

  it('hides the upgrade button for members', async () => {
    render(FeatureLocked, { feature: 'Sessions', canManage: false });
    await waitFor(() => expect(h.getAuthConfig).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Upgrade' })).toBeNull();
  });

  it('hides the upgrade button when the instance has no upgrade path', async () => {
    h.getAuthConfig.mockResolvedValue({ upgradeEnabled: false });
    render(FeatureLocked, { feature: 'Sessions', canManage: true });
    await waitFor(() => expect(h.getAuthConfig).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Upgrade' })).toBeNull();
  });
});
