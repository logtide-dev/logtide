import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

// Automatic ticks are fired by hand.
const poll = vi.hoisted(() => ({ tick: () => {} }));
vi.mock('$lib/utils/visible-polling', () => ({
  startVisiblePolling: (fn: () => void) => {
    poll.tick = fn;
    return () => {};
  },
}));

const h = vi.hoisted(() => ({
  getUsers: vi.fn(),
  getOrganizations: vi.fn(),
  getOrganizationDetails: vi.fn(),
  getProjects: vi.fn(),
  getProjectsSummary: vi.fn(),
  getProjectDetails: vi.fn(),
  getUsage: vi.fn(),
  getUsageBreakdown: vi.fn(),
  getStorageUsage: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/api/admin', () => ({ adminAPI: h }));
vi.mock('$lib/api/usage', () => ({
  getUsage: h.getUsage,
  getUsageBreakdown: h.getUsageBreakdown,
  getStorageUsage: h.getStorageUsage,
}));
vi.mock('$lib/stores/toast', () => ({ toastStore: { error: h.toastError, success: vi.fn() } }));

import { page } from '$app/state';
import { authStore } from '$lib/stores/auth';
import Users from './users/+page.svelte';
import Organizations from './organizations/+page.svelte';
import Projects from './projects/+page.svelte';
import Project from './projects/[id]/+page.svelte';
import Usage from './usage/+page.svelte';

const settle = () => new Promise((r) => setTimeout(r, 0));

function visit(path: string) {
  (page as { url: URL }).url = new URL(`http://localhost/dashboard/admin/${path}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.values(h).forEach((m) => m.mockReset());
  localStorage.clear();
  for (const key of ['users', 'organizations', 'projects', 'project-detail', 'usage']) {
    localStorage.setItem(`logtide:auto-refresh:admin-${key}`, '10000');
  }
  authStore.setAuth({ id: 'u1', email: 'a@b.c', name: 'A', is_admin: true }, 'token');
  h.getProjectsSummary.mockResolvedValue(null);
});

describe('admin lists: a good tick clears an earlier error', () => {
  it.each([
    ['users', Users, h.getUsers, { users: [], total: 0 }],
    ['organizations', Organizations, h.getOrganizations, { organizations: [], total: 0 }],
    ['projects', Projects, h.getProjects, { projects: [], total: 0 }],
  ])('%s', async (path, Page, load, empty) => {
    visit(path);
    load.mockRejectedValueOnce(new Error('first failed'));
    load.mockResolvedValue(empty);
    render(Page as never);
    expect((await screen.findAllByText('first failed')).length).toBeGreaterThan(0);
    poll.tick();
    await waitFor(() => expect(screen.queryByText('first failed')).toBeNull());
  });
});

describe('admin lists: a tick leaves a load in flight alone', () => {
  it.each([
    ['users', Users, h.getUsers],
    ['organizations', Organizations, h.getOrganizations],
    ['projects', Projects, h.getProjects],
  ])('%s', async (path, Page, load) => {
    visit(path);
    load.mockReturnValue(new Promise(() => {}));
    render(Page as never);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    poll.tick();
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe('admin project detail ticks', () => {
  it('a failed tick shows no toast and keeps the project', async () => {
    visit('projects/p1');
    (page as { params: Record<string, string> }).params = { id: 'p1' };
    h.getProjectDetails.mockResolvedValueOnce({
      id: 'p1',
      name: 'Main',
      organization_id: 'o1',
      organization_name: 'Acme',
      created_at: '2026-10-01T00:00:00Z',
      updated_at: '2026-10-01T00:00:00Z',
      logsCount: 0,
      apiKeys: [],
      alertRules: [],
      sigmaRules: [],
    });
    h.getProjectDetails.mockRejectedValue(new Error('tick failed'));
    render(Project as never);
    await screen.findByRole('heading', { level: 1, name: 'Main' });
    poll.tick();
    await waitFor(() => expect(h.getProjectDetails).toHaveBeenCalledTimes(2));
    await settle();
    expect(h.toastError).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { level: 1, name: 'Main' })).toBeInTheDocument();
  });
});

describe('admin usage ticks', () => {
  it('a failed tick keeps the data and shows no toast', async () => {
    visit('usage?org=o1');
    h.getOrganizationDetails.mockResolvedValue({ id: 'o1', name: 'Acme', slug: 'acme' });
    h.getUsage.mockResolvedValue({ usage: [] });
    h.getUsageBreakdown.mockResolvedValue({
      breakdown: { byType: [{ type: 'logs.ingested.events', quantity: 1 }], byProject: [], byService: [], byLevel: [] },
    });
    h.getStorageUsage.mockResolvedValue({ current: 2048, series: [] });
    render(Usage as never);
    await screen.findByText('Log events ingested');

    h.getUsage.mockRejectedValue(new Error('tick failed'));
    poll.tick();
    await waitFor(() => expect(h.getUsage).toHaveBeenCalledTimes(4));
    await settle();
    expect(h.toastError).not.toHaveBeenCalled();
    expect(screen.queryByText('tick failed')).toBeNull();
    expect(screen.getByText('Log events ingested')).toBeInTheDocument();
  });
});
