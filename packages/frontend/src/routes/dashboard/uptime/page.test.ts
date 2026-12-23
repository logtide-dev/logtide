import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  listMonitors: vi.fn(),
  getProjects: vi.fn(),
}));

vi.mock('$lib/components/app/ScopeBar.svelte', async () => ({
  default: (await import('../../../test-stubs/ScopeBar.stub.svelte')).default,
}));
vi.mock('$lib/api/monitoring', async (orig) => ({
  ...(await orig<typeof import('$lib/api/monitoring')>()),
  listMonitors: h.listMonitors,
}));
vi.mock('$lib/api/projects', () => ({
  ProjectsAPI: class {
    getProjects = h.getProjects;
  },
  projectsAPI: { getProjects: h.getProjects },
}));
vi.mock('$lib/api/usage', () => ({ getCapabilityUsage: vi.fn().mockResolvedValue({ capabilities: [] }) }));
vi.mock('$lib/stores/capabilities', () => ({ capabilitiesStore: { load: vi.fn(), limitOf: vi.fn().mockReturnValue(null) } }));
vi.mock('$lib/utils/upgrade-availability', () => ({
  instanceUpgradeEnabled: () => false,
  loadUpgradeAvailability: vi.fn().mockResolvedValue(undefined),
}));

import { page } from '$app/state';
import { organizationStore } from '$lib/stores/organization';
import { scopeStore } from '$lib/stores/scope';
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
  h.getProjects.mockResolvedValue({ projects: [{ id: 'p1', name: 'Project One' }] });
  h.listMonitors.mockResolvedValue({ monitors: [] });
  (page as { url: URL }).url = new URL('http://localhost/dashboard/uptime');
  scopeStore.reset();
  scopeStore.setProjects(['p1']);
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ ...org });
});

describe('uptime page', () => {
  it('is off by default and the button reloads the monitors', async () => {
    render(Page);
    await waitFor(() => expect(h.listMonitors).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('refresh-interval')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(h.listMonitors).toHaveBeenCalledTimes(2));
  });

  it('remembers the interval chosen in the menu and ticks with it', async () => {
    localStorage.setItem('logtide:auto-refresh:uptime', '10000');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(Page);
      await waitFor(() => expect(h.listMonitors).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId('refresh-interval')).toHaveTextContent('10s');
      await vi.advanceTimersByTimeAsync(10_000);
      await waitFor(() => expect(h.listMonitors).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('uptime page opened from a volume detector', () => {
  it('starts the new monitor as a log heartbeat of that service', async () => {
    (page as { url: URL }).url = new URL(
      'http://localhost/dashboard/uptime?create=1&type=log_heartbeat&service=cron&project=p1',
    );
    render(Page);
    const field = (await screen.findByLabelText('Service name')) as HTMLInputElement;
    expect(field.value).toBe('cron');
  });
});

describe('uptime page when the monitors cannot be loaded', () => {
  it('shows the error and not an empty list', async () => {
    h.listMonitors.mockRejectedValue(new Error('Internal Server Error'));
    render(Page);
    expect(await screen.findByText('Could not load monitors')).toBeInTheDocument();
    expect(screen.queryByText('No monitors yet')).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

describe('uptime page when the projects cannot be loaded', () => {
  it('shows the error with a retry and no empty state', async () => {
    h.getProjects.mockRejectedValue(new Error('Internal Server Error'));
    render(Page);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load projects');
    expect(screen.queryByText('Create a project first')).toBeNull();
    h.getProjects.mockResolvedValue({ projects: [{ id: 'p1', name: 'One' }] });
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});
