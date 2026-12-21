import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ api: {} as Record<string, (...args: unknown[]) => unknown> }));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/api/admin', () => ({
  adminAPI: new Proxy({}, { get: (_t, prop: string) => (...args: unknown[]) => h.api[prop]?.(...args) }),
}));

vi.mock('$lib/components/admin/IngestionVolumeChart.svelte', async () => ({
  default: (await import('../../../test-stubs/Empty.stub.svelte')).default,
}));

import { page } from '$app/state';
import { authStore } from '$lib/stores/auth';
import Ingestion from './ingestion/+page.svelte';
import SystemHealth from './system-health/+page.svelte';
import AdminProjects from './projects/+page.svelte';
import AdminProject from './projects/[id]/+page.svelte';
import AdminUsers from './users/+page.svelte';
import AdminOrganizations from './organizations/+page.svelte';

const vol = (events: number, bytes: number) => ({ events, bytes });
const volumeStats = {
  range: '24h', from: '', to: '', bucketSeconds: 3600, meteringEnabled: true,
  current: { logs: vol(10, 10), spans: vol(0, 0), metrics: vol(0, 0) },
  previous: { logs: vol(0, 0), spans: vol(0, 0), metrics: vol(0, 0) },
  lastHour: { logs: vol(0, 0), spans: vol(0, 0), metrics: vol(0, 0) },
  timeline: [], problems: [], organizations: [], projects: [],
};

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  class RO {
    observe() {}
    disconnect() {}
    unobserve() {}
  }
  vi.stubGlobal('ResizeObserver', RO);
  localStorage.clear();
  h.api = {};
  authStore.setAuth({ id: 'u1', email: 'a@b.c', name: 'A', is_admin: true }, 'token');
  (page as { url: URL; params: Record<string, string> }).url = new URL('http://localhost/dashboard/admin');
  (page as { params: Record<string, string> }).params = { id: 'p1' };
});

describe('admin refresh controls', () => {
  it('ingestion keeps the 30s default and the button reloads', async () => {
    const getIngestionStats = vi.fn().mockResolvedValue(volumeStats);
    h.api = { getIngestionStats };
    render(Ingestion as never);
    await waitFor(() => expect(getIngestionStats).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('refresh-interval')).toHaveTextContent('30s');
    await click('Refresh');
    await waitFor(() => expect(getIngestionStats).toHaveBeenCalledTimes(2));
  });

  it('system health keeps the 1m default and the button reloads', async () => {
    const getHealthStats = vi.fn().mockResolvedValue({
      storageEngine: 'timescale',
      database: { status: 'healthy', latency: 3, connections: 4 },
      redis: { status: 'healthy', latency: 1 },
      pool: { totalConnections: 1, idleConnections: 1, waitingRequests: 0 },
      overall: 'healthy',
    });
    const empty = vi.fn().mockRejectedValue(new Error('not needed here'));
    h.api = {
      getHealthStats,
      getDatabaseStats: empty,
      getPerformanceStats: empty,
      getRedisStats: empty,
      getCompressionStats: vi.fn().mockResolvedValue({ hypertables: [] }),
      getContinuousAggregates: vi.fn().mockResolvedValue({ aggregates: [] }),
      getSlowQueries: empty,
      getIngestionHealth: empty,
    };
    render(SystemHealth as never);
    await waitFor(() => expect(getHealthStats).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('refresh-interval')).toHaveTextContent('1m');
    await click('Refresh');
    await waitFor(() => expect(getHealthStats).toHaveBeenCalledTimes(2));
  });

  it('projects list is off by default and the button reloads', async () => {
    const getProjects = vi.fn().mockResolvedValue({ projects: [], total: 0, totalPages: 1 });
    const getProjectsSummary = vi.fn().mockResolvedValue({ total: 0, logsWindowDays: 30 });
    h.api = { getProjects, getProjectsSummary };
    render(AdminProjects as never);
    await waitFor(() => expect(getProjects).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('refresh-interval')).toBeNull();
    await click('Refresh');
    await waitFor(() => expect(getProjects).toHaveBeenCalledTimes(2));
    expect(getProjectsSummary).toHaveBeenCalledTimes(2);
  });

  it('project detail reloads from the button', async () => {
    const getProjectDetails = vi.fn().mockResolvedValue({
      id: 'p1', name: 'Web', organizationId: 'o1', organizationName: 'Acme', apiKeys: [], alertRules: [], sigmaRules: [],
      createdAt: '2026-01-01T00:00:00Z', logCount: 0,
    });
    h.api = { getProjectDetails };
    render(AdminProject as never);
    await waitFor(() => expect(getProjectDetails).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument());
    await click('Refresh');
    await waitFor(() => expect(getProjectDetails).toHaveBeenCalledTimes(2));
  });

  it('users list reloads from the button', async () => {
    const getUsers = vi.fn().mockResolvedValue({ users: [], total: 0 });
    h.api = { getUsers };
    render(AdminUsers as never);
    await waitFor(() => expect(getUsers).toHaveBeenCalledTimes(1));
    await click('Refresh');
    await waitFor(() => expect(getUsers).toHaveBeenCalledTimes(2));
  });

  it('organizations list reloads from the button', async () => {
    const getOrganizations = vi.fn().mockResolvedValue({ organizations: [], total: 0 });
    h.api = { getOrganizations };
    render(AdminOrganizations as never);
    await waitFor(() => expect(getOrganizations).toHaveBeenCalledTimes(1));
    await click('Refresh');
    await waitFor(() => expect(getOrganizations).toHaveBeenCalledTimes(2));
  });
});
