import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  getMonitor: vi.fn(),
  getResults: vi.fn(),
  getUptime: vi.fn(),
  getSummary: vi.fn(),
  getResponseTimes: vi.fn(),
  getOutages: vi.fn(),
}));

vi.mock('$lib/api/monitoring', async (orig) => ({
  ...(await orig<typeof import('$lib/api/monitoring')>()),
  getMonitor: h.getMonitor,
  getMonitorResults: h.getResults,
  getMonitorUptime: h.getUptime,
  getMonitorUptimeSummary: h.getSummary,
  getMonitorResponseTimes: h.getResponseTimes,
  getMonitorOutages: h.getOutages,
}));
vi.mock('$lib/stores/capabilities', () => ({ capabilitiesStore: { load: vi.fn() } }));

import { page } from '$app/state';
import { organizationStore } from '$lib/stores/organization';
import Page from './+page.svelte';

const org = {
  id: 'org-1',
  name: 'Acme',
  slug: 'acme',
  ownerId: 'user-1',
  role: 'owner' as const,
  retentionDays: 90,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

beforeEach(() => {
  localStorage.clear();
  Object.values(h).forEach((m) => m.mockReset());
  // The monitor itself is not under test: the header with the refresh control is.
  h.getMonitor.mockRejectedValue(new Error('not found'));
  h.getResults.mockResolvedValue({ results: [] });
  h.getUptime.mockResolvedValue({ history: [] });
  h.getSummary.mockResolvedValue(null);
  h.getResponseTimes.mockResolvedValue({ points: [] });
  h.getOutages.mockResolvedValue({ outages: [] });
  (page as { params: Record<string, string> }).params = { id: 'm1' };
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ ...org });
});

describe('monitor detail page', () => {
  it('is off by default and the button reloads the monitor', async () => {
    render(Page);
    await waitFor(() => expect(h.getMonitor).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('refresh-interval')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(h.getMonitor).toHaveBeenCalledTimes(2));
  });

  it('remembers the interval chosen in the menu', async () => {
    render(Page);
    await waitFor(() => expect(h.getMonitor).toHaveBeenCalledTimes(1));
    await fireEvent.keyDown(screen.getByRole('button', { name: 'Auto-refresh options' }), { key: 'Enter' });
    await fireEvent.click(await screen.findByRole('menuitemradio', { name: '30s' }));
    expect(localStorage.getItem('logtide:auto-refresh:uptime-detail')).toBe('30000');
    expect(screen.getByTestId('refresh-interval')).toHaveTextContent('30s');
  });
});

describe('monitor detail page when a section cannot be loaded', () => {
  it('shows the errors instead of no outages or no response times', async () => {
    h.getMonitor.mockResolvedValue({
      monitor: {
        id: 'm1',
        organizationId: 'org-1',
        projectId: 'p1',
        name: 'API',
        type: 'http',
        target: 'https://example.com',
        enabled: true,
        intervalSeconds: 60,
        timeoutSeconds: 10,
        failureThreshold: 3,
        gracePeriodSeconds: null,
        httpConfig: null,
        checkConfig: null,
        severity: 'high',
        status: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    h.getResponseTimes.mockRejectedValue(new Error('down'));
    h.getOutages.mockRejectedValue(new Error('down'));
    render(Page);
    expect(await screen.findByText('Could not load response times')).toBeInTheDocument();
    expect(screen.getByText('Could not load outages')).toBeInTheDocument();
    expect(screen.queryByText(/No outages/i)).toBeNull();
    h.getOutages.mockResolvedValue({ outages: [] });
    await fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[1]);
    await waitFor(() => expect(screen.queryByText('Could not load outages')).toBeNull());
  });
});
