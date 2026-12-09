import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ listCapabilities: vi.fn() }));
vi.mock('$lib/api/capabilities', () => ({ listCapabilities: h.listCapabilities }));

import { capabilitiesStore } from '$lib/stores/capabilities';
import OrganizationPausedBanner from './OrganizationPausedBanner.svelte';

const TEXT = 'This organization is paused: data ingestion and uptime checks are stopped.';

beforeEach(() => {
  capabilitiesStore.reset();
  h.listCapabilities.mockReset();
});

describe('OrganizationPausedBanner', () => {
  it('shows the banner when organization.active is off', async () => {
    h.listCapabilities.mockResolvedValue({ 'organization.active': { kind: 'boolean', enabled: false } });
    render(OrganizationPausedBanner, { organizationId: 'org1' });
    expect(await screen.findByText(TEXT)).toBeInTheDocument();
  });

  it('shows nothing when the organization is active', async () => {
    h.listCapabilities.mockResolvedValue({ 'organization.active': { kind: 'boolean', enabled: true } });
    render(OrganizationPausedBanner, { organizationId: 'org1' });
    await waitFor(() => expect(h.listCapabilities).toHaveBeenCalledWith('org1'));
    await Promise.resolve();
    expect(screen.queryByTestId('organization-paused-banner')).toBeNull();
  });

  it('shows nothing when the key is absent (default active)', async () => {
    h.listCapabilities.mockResolvedValue({});
    render(OrganizationPausedBanner, { organizationId: 'org1' });
    await waitFor(() => expect(h.listCapabilities).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByTestId('organization-paused-banner')).toBeNull();
  });

  it('does not render before the capabilities have settled', async () => {
    let resolve!: (v: unknown) => void;
    h.listCapabilities.mockImplementation(() => new Promise((r) => (resolve = r)));
    render(OrganizationPausedBanner, { organizationId: 'org1' });
    expect(screen.queryByTestId('organization-paused-banner')).toBeNull();
    resolve({ 'organization.active': { kind: 'boolean', enabled: false } });
    expect(await screen.findByTestId('organization-paused-banner')).toBeInTheDocument();
  });

  it('shows nothing when the lookup fails', async () => {
    h.listCapabilities.mockRejectedValue(new Error('boom'));
    render(OrganizationPausedBanner, { organizationId: 'org1' });
    await waitFor(() => expect(h.listCapabilities).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByTestId('organization-paused-banner')).toBeNull();
  });
});
