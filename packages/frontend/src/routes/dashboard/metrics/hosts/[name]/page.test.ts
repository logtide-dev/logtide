import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';
import type { HostSourceDetail, SourceSignalValue } from '@logtide/shared';

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  getHostSource: vi.fn(),
  getSources: vi.fn(),
  panelsData: vi.fn(),
  query: vi.fn(),
  customizeSource: vi.fn(),
  getCatalog: vi.fn(),
  getProjects: vi.fn(),
  getLogs: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: h.goto }));
vi.mock('$lib/components/app/ScopeBar.svelte', async () => ({
  default: (await import('../../../../../test-stubs/ScopeBar.stub.svelte')).default,
}));
vi.mock('$lib/components/hardware/HardwareHostPanel.svelte', async () => ({
  default: (await import('../../../../../test-stubs/HardwarePanel.stub.svelte')).default,
}));
vi.mock('$lib/components/custom-dashboards/panels/TraceVolumePanel.svelte', async () => ({
  default: (await import('../../../../../test-stubs/TracePanel.stub.svelte')).default,
}));
vi.mock('$lib/components/custom-dashboards/panels/TraceLatencyPanel.svelte', async () => ({
  default: (await import('../../../../../test-stubs/TracePanel.stub.svelte')).default,
}));
vi.mock('$lib/components/metrics/sources/SourceTracesTab.svelte', async () => ({
  default: (await import('../../../../../test-stubs/SourceTab.stub.svelte')).default,
}));
vi.mock('$lib/components/metrics/sources/SourceLogsTab.svelte', async () => ({
  default: (await import('../../../../../test-stubs/SourceTab.stub.svelte')).default,
}));
vi.mock('$lib/components/metrics/v2/MetricSeriesView.svelte', async () => ({
  default: (await import('../../../../../test-stubs/SeriesView.stub.svelte')).default,
}));
vi.mock('$lib/api/metrics-v2', () => ({
  metricsV2API: {
    getHostSource: h.getHostSource,
    getSources: h.getSources,
    panelsData: h.panelsData,
    query: h.query,
    customizeSource: h.customizeSource,
    getCatalog: h.getCatalog,
  },
}));
vi.mock('$lib/api/projects', () => ({
  ProjectsAPI: class {
    getProjects = h.getProjects;
  },
}));
vi.mock('$lib/api/logs', () => ({ logsAPI: { getLogs: h.getLogs } }));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: vi.fn(), warning: vi.fn(), error: h.toastError, info: vi.fn() },
}));

import Page from './+page.svelte';
import { page } from '$app/state';
import { authStore } from '$lib/stores/auth';
import { organizationStore } from '$lib/stores/organization';
import { scopeStore } from '$lib/stores/scope';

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

const sig = (value: number | null, unit: string | null = '%'): SourceSignalValue => ({ value, unit, spark: [] });

function detail(extra: Partial<HostSourceDetail> = {}): HostSourceDetail {
  return {
    kind: 'host',
    name: 'vps-app',
    projectIds: ['p1'],
    lastSeen: new Date().toISOString(),
    status: 'warning',
    statusReason: 'CPU at 91%',
    cpu: sig(91),
    memory: sig(64),
    disk: sig(41),
    network: sig(1_200_000, 'By/s'),
    load: sig(3.4, '1'),
    hardwareStatus: null,
    hardwareHosts: [],
    services: ['api-gateway', 'checkout-api'],
    os: 'Debian 12',
    metricCount: 3,
    info: { os: 'Debian 12', kernel: '6.1.0', cpuCount: 4, memoryBytes: 8 * 1024 ** 3, uptimeSeconds: 41 * 86400, agentVersion: '1.1.0' },
    metricNames: ['system.cpu.utilization', 'system.memory.usage', 'custom.thing'],
    ...extra,
  };
}

function setUrl(search = '') {
  (page as { url: URL }).url = new URL(`http://localhost/dashboard/metrics/hosts/vps-app${search}`);
  (page as { params: Record<string, string> }).params = { name: 'vps-app' };
}

beforeEach(() => {
  localStorage.clear();
  Object.values(h).forEach((m) => m.mockReset());
  setUrl();
  h.getProjects.mockResolvedValue({ projects: [{ id: 'p1', name: 'production' }, { id: 'p2', name: 'staging' }] });
  h.getHostSource.mockResolvedValue(detail());
  h.getSources.mockResolvedValue({ hosts: [], services: [] });
  h.panelsData.mockResolvedValue({ panels: {} });
  h.query.mockResolvedValue({ series: [], queries: [] });
  h.getLogs.mockResolvedValue({ logs: [] });
  h.customizeSource.mockResolvedValue({ dashboardId: 'dash-9' });
  h.getCatalog.mockResolvedValue({ metrics: [] });
  scopeStore.reset();
  authStore.setAuth({ id: 'user-1', email: 'a@b.c', name: 'Test User' }, 'token-1');
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ ...org });
});

describe('host page', () => {
  it('loads the host with the org scope and shows the header', async () => {
    render(Page);
    expect(await screen.findByTestId('status-reason')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'vps-app', level: 1 })).toBeTruthy();
    const args = h.getHostSource.mock.calls[0];
    expect(args[0]).toBe('vps-app');
    expect(args[1].organizationId).toBe('org-1');
    expect(screen.getByTestId('status-reason').textContent).toContain('CPU at 91%');
    const info = screen.getByText(/Debian 12/);
    expect(info.textContent).toContain('4 vCPU');
    expect(info.textContent).toContain('uptime 41 days');
    expect(info.textContent).toContain('agent 1.1.0');
    expect(info.textContent).toContain('project production');
  });

  it('shows the host tabs with counts and Resources first, and links its metrics to the catalog', async () => {
    render(Page);
    await screen.findByRole('tablist');
    const tabs = within(screen.getByRole('tablist')).getAllByRole('tab').map((t) => t.textContent?.trim());
    expect(tabs).toEqual(['Resources', 'Hardware', 'Services (2)', 'Logs', 'Traces']);
    const catalog = screen.getByTestId('source-catalog-link');
    expect(catalog.textContent).toContain('Metrics (3)');
    expect(new URL(catalog.getAttribute('href') ?? '', 'http://x').searchParams.get('source')).toBe('host:vps-app');
    expect(screen.getByRole('tab', { name: 'Resources' }).getAttribute('aria-selected')).toBe('true');
  });

  it('writes the tab to the URL', async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole('tab', { name: 'Logs' }));
    expect(h.goto).toHaveBeenCalledWith('/dashboard/metrics/hosts/vps-app?tab=logs', expect.objectContaining({ replaceState: true }));
  });

  it('shows the KPI row from the summary signals', async () => {
    render(Page);
    const cpu = await screen.findByTestId('kpi-cpu');
    expect(cpu.textContent).toContain('91');
    expect(screen.getByTestId('kpi-memory').textContent).toContain('64');
    expect(screen.getByTestId('kpi-load')).toBeTruthy();
  });

  it('renders the template panels the host can fill, with the host variable', async () => {
    h.panelsData.mockImplementation(async (req: { panels: Array<{ id: string }> }) => ({
      panels: Object.fromEntries(req.panels.map((p) => [p.id, { data: { series: [], queries: [] } }])),
    }));
    render(Page);
    await waitFor(() => expect(h.panelsData).toHaveBeenCalled());
    const req = h.panelsData.mock.calls[0][0];
    expect(req.organizationId).toBe('org-1');
    expect(req.variables).toEqual({ host: 'vps-app' });
    const configs = req.panels.map((p: { config: { title: string } }) => p.config.title);
    expect(configs).toContain('CPU by state');
    expect(configs).toContain('Memory');
    // Panels that need metrics the host does not send are not requested
    expect(configs).not.toContain('Load average');
    expect(await screen.findByTestId('template-panel-cpu-state')).toBeTruthy();
    expect(screen.getAllByTestId('series-view').length).toBeGreaterThan(0);
  });

  it('shows the error of a panel that failed', async () => {
    h.panelsData.mockImplementation(async (req: { panels: Array<{ id: string }> }) => ({
      panels: Object.fromEntries(req.panels.map((p) => [p.id, { error: 'query failed' }])),
    }));
    render(Page);
    expect((await screen.findAllByText('query failed')).length).toBeGreaterThan(0);
  });

  it('customize creates the dashboard and opens it', async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole('button', { name: 'Customize' }));
    await waitFor(() => expect(h.customizeSource).toHaveBeenCalledWith('host', 'vps-app', { organizationId: 'org-1', projectIds: null }));
    await waitFor(() => expect(h.goto).toHaveBeenCalledWith('/dashboard?id=dash-9'));
  });

  it('customize reports a failure and stays', async () => {
    h.customizeSource.mockRejectedValue(new Error('Dashboard limit reached'));
    render(Page);
    await fireEvent.click(await screen.findByRole('button', { name: 'Customize' }));
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('Dashboard limit reached'));
    expect(h.goto).not.toHaveBeenCalledWith(expect.stringContaining('/dashboard?id='));
  });

  it('opens Explore prefilled on the host', async () => {
    render(Page);
    const link = await screen.findByRole('link', { name: /Open in Explore/ });
    const url = new URL(link.getAttribute('href') ?? '', 'http://x');
    expect(url.pathname).toBe('/dashboard/metrics/explore');
    const q = JSON.parse(atob((url.searchParams.get('q') ?? '').replace(/-/g, '+').replace(/_/g, '/')));
    expect(q.queries[0].filters).toEqual([{ scope: 'resource', key: 'host.name', op: 'eq', values: ['vps-app'] }]);
  });

  it('hardware tab shows setup help when the host has no hardware data', async () => {
    setUrl('?tab=hardware');
    render(Page);
    expect(await screen.findByTestId('hardware-empty')).toBeTruthy();
  });

  it('hardware tab embeds the hardware panel for the host id', async () => {
    setUrl('?tab=hardware');
    h.getHostSource.mockResolvedValue(detail({ hardwareHosts: [{ projectId: 'p1', id: 'hw-1' }] }));
    render(Page);
    expect((await screen.findByTestId('hardware-panel')).textContent).toContain('hw-1');
  });

  it('hardware tab offers a project switcher when several hardware hosts exist', async () => {
    setUrl('?tab=hardware');
    h.getHostSource.mockResolvedValue(
      detail({
        hardwareHosts: [
          { projectId: 'p1', id: 'hw-1' },
          { projectId: 'p2', id: 'hw-2' },
        ],
      }),
    );
    render(Page);
    expect((await screen.findByTestId('hardware-panel')).textContent).toContain('hw-1');
    await fireEvent.click(screen.getByRole('button', { name: 'staging' }));
    await waitFor(() => expect(screen.getByTestId('hardware-panel').textContent).toContain('hw-2'));
  });

  it('hardware tab opens the hardware host named by ?hw= (from the Hardware page)', async () => {
    setUrl('?tab=hardware&hw=hw-2');
    h.getHostSource.mockResolvedValue(
      detail({
        hardwareHosts: [
          { projectId: 'p1', id: 'hw-1' },
          { projectId: 'p2', id: 'hw-2' },
        ],
      }),
    );
    render(Page);
    expect((await screen.findByTestId('hardware-panel')).textContent).toContain('hw-2');
  });

  it('hardware tab leads back to the Hardware page, other tabs to Metrics', async () => {
    setUrl('?tab=hardware');
    const view = render(Page);
    await screen.findByRole('heading', { name: 'vps-app', level: 1 });
    expect(screen.getByRole('link', { name: 'Hardware' }).getAttribute('href')).toBe('/dashboard/hardware');
    view.unmount();

    setUrl('');
    render(Page);
    await screen.findByRole('heading', { name: 'vps-app', level: 1 });
    expect(screen.getByRole('link', { name: 'Hosts' }).getAttribute('href')).toBe('/dashboard/metrics?kind=host');
  });

  it('services tab lists the services on the host with links', async () => {
    setUrl('?tab=services');
    render(Page);
    const rows = await screen.findAllByTestId('related-row');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByRole('link', { name: 'api-gateway' }).getAttribute('href')).toBe('/dashboard/metrics/services/api-gateway');
  });

  it('logs tab renders the source logs for the host, the selected scope and the page window', async () => {
    setUrl('?tab=logs');
    render(Page);
    const tab = await screen.findByTestId('source-tab-stub');
    expect(tab.dataset.kind).toBe('host');
    expect(tab.dataset.name).toBe('vps-app');
    // Nothing picked: every project of the organization, not only the ones that report metrics for the host.
    expect(tab.dataset.projects).toBe('p1,p2');
    expect(Date.parse(tab.dataset.to ?? '')).toBeGreaterThan(Date.parse(tab.dataset.from ?? ''));
  });

  it('traces tab renders the source traces for the host', async () => {
    setUrl('?tab=traces');
    render(Page);
    const tab = await screen.findByTestId('source-tab-stub');
    expect(tab.dataset.kind).toBe('host');
    expect(tab.dataset.name).toBe('vps-app');
    expect(tab.dataset.projects).toBe('p1,p2');
  });

  it('logs and traces tabs follow the projects picked in the scope bar', async () => {
    scopeStore.set({ projectIds: ['p2'], range: { kind: 'preset', preset: '24h' } });
    setUrl('?tab=traces&project=p2');
    render(Page);
    const tab = await screen.findByTestId('source-tab-stub');
    expect(tab.dataset.projects).toBe('p2');
  });

  it('an old ?tab=metrics link opens Resources', async () => {
    setUrl('?tab=metrics');
    render(Page);
    await screen.findByRole('tablist');
    expect(screen.getByRole('tab', { name: 'Resources' }).getAttribute('aria-selected')).toBe('true');
  });

  it('does not ask again while the last answer is still on its way', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      h.getHostSource.mockImplementationOnce(() => new Promise(() => undefined));
      render(Page);
      await waitFor(() => expect(h.getHostSource).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(150_000);
      expect(h.getHostSource).toHaveBeenCalledTimes(1);
      // Asking by hand still works, and once it answered the refresh goes on.
      await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      expect(h.getHostSource).toHaveBeenCalledTimes(2);
      expect(await screen.findByRole('tablist')).toBeTruthy();
      await vi.advanceTimersByTimeAsync(60_000);
      await waitFor(() => expect(h.getHostSource).toHaveBeenCalledTimes(3));
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the one minute default and uses the interval the user chose before', async () => {
    render(Page);
    await screen.findByRole('tablist');
    expect(screen.getByTestId('refresh-interval')).toHaveTextContent('1m');
    cleanup();
    localStorage.setItem('logtide:auto-refresh:metrics-source-detail', '30000');
    render(Page);
    await screen.findByRole('tablist');
    expect(screen.getByTestId('refresh-interval')).toHaveTextContent('30s');
  });

  it('shows an error with a retry when the host cannot be loaded', async () => {
    h.getHostSource.mockRejectedValueOnce(new Error('Host not found'));
    render(Page);
    expect(await screen.findByText('Could not load this host')).toBeTruthy();
    expect(screen.getByText('Host not found')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('tablist')).toBeTruthy();
  });
});

describe('host page when the projects cannot be loaded', () => {
  it('says so on the logs tab instead of claiming there is no project', async () => {
    h.getProjects.mockRejectedValue(new Error('Internal Server Error'));
    setUrl('?tab=logs');
    render(Page);
    expect(await screen.findByText('Could not load projects')).toBeInTheDocument();
    expect(screen.queryByText(/reports to no project/)).toBeNull();
    h.getProjects.mockResolvedValue({ projects: [{ id: 'p1', name: 'production' }] });
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText('Could not load projects')).toBeNull());
  });
});
