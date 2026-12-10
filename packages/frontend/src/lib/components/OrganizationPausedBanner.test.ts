import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ listCapabilities: vi.fn() }));
vi.mock('$lib/api/capabilities', () => ({ listCapabilities: h.listCapabilities }));

import { capabilitiesStore } from '$lib/stores/capabilities';
import OrganizationPausedBanner from './OrganizationPausedBanner.svelte';

const TEXT = 'This organization is paused: data ingestion and uptime checks are stopped.';

afterEach(() => {
  vi.useRealTimers();
});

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

  describe('re-checks', () => {
    const OFF = { 'organization.active': { kind: 'boolean', enabled: false } };
    const ON = { 'organization.active': { kind: 'boolean', enabled: true } };

    it('hides the banner after a timed re-fetch returns enabled', async () => {
      vi.useFakeTimers();
      h.listCapabilities.mockResolvedValueOnce(OFF).mockResolvedValue(ON);
      render(OrganizationPausedBanner, { organizationId: 'org1' });
      await vi.advanceTimersByTimeAsync(0);
      expect(screen.getByTestId('organization-paused-banner')).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.listCapabilities).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId('organization-paused-banner')).toBeNull();
    });

    it('Check again re-fetches', async () => {
      h.listCapabilities.mockResolvedValueOnce(OFF).mockResolvedValue(ON);
      render(OrganizationPausedBanner, { organizationId: 'org1' });
      await fireEvent.click(await screen.findByRole('button', { name: 'Check again' }));
      await waitFor(() => expect(screen.queryByTestId('organization-paused-banner')).toBeNull());
      expect(h.listCapabilities).toHaveBeenCalledTimes(2);
    });

    it('re-fetches when the tab becomes visible', async () => {
      h.listCapabilities.mockResolvedValueOnce(OFF).mockResolvedValue(ON);
      render(OrganizationPausedBanner, { organizationId: 'org1' });
      await screen.findByTestId('organization-paused-banner');
      document.dispatchEvent(new Event('visibilitychange'));
      await waitFor(() => expect(screen.queryByTestId('organization-paused-banner')).toBeNull());
    });

    it('clears the timers on unmount', async () => {
      vi.useFakeTimers();
      h.listCapabilities.mockResolvedValue(OFF);
      const { unmount } = render(OrganizationPausedBanner, { organizationId: 'org1' });
      await vi.advanceTimersByTimeAsync(0);
      unmount();
      await vi.advanceTimersByTimeAsync(30000);
      expect(h.listCapabilities).toHaveBeenCalledTimes(1);
    });

    it('does not fetch again while the organization is active', async () => {
      vi.useFakeTimers();
      h.listCapabilities.mockResolvedValue(ON);
      render(OrganizationPausedBanner, { organizationId: 'org1' });
      await vi.advanceTimersByTimeAsync(30000);
      document.dispatchEvent(new Event('visibilitychange'));
      expect(h.listCapabilities).toHaveBeenCalledTimes(1);
    });
  });
});
