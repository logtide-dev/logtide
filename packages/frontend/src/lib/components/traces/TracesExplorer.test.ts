import { chooseRowAction } from '$lib/test-utils/row-menu';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Every echarts instance, with the element it was created on, so a test can drive the
// volume chart and the latency histogram separately.
const charts: { el: HTMLElement; handlers: Record<string, (p: unknown) => void> }[] = [];

vi.mock('echarts', () => ({
  init: (el: HTMLElement) => {
    const entry = { el, handlers: {} as Record<string, (p: unknown) => void> };
    charts.push(entry);
    return {
      setOption: vi.fn(),
      dispatchAction: vi.fn(),
      resize: vi.fn(),
      dispose: vi.fn(),
      on: (name: string, ...rest: unknown[]) => {
        entry.handlers[name] = rest[rest.length - 1] as (p: unknown) => void;
      },
      off: vi.fn(),
    };
  },
}));

vi.mock('$app/environment', () => ({ browser: true }));

vi.mock('$app/state', async () => {
  const mod = await import('./test-page-state.svelte');
  return { page: mod.page };
});

vi.mock('$app/navigation', async () => {
  const mod = await import('./test-page-state.svelte');
  return {
    goto: vi.fn(async (url: string | URL) => {
      mod.page.url = new URL(String(url), 'http://localhost');
    }),
  };
});

vi.mock('$lib/stores/organization', async () => {
  const { writable } = await import('svelte/store');
  return { currentOrganization: writable({ id: 'o1', name: 'Org' }) };
});

const orgProjects = vi.hoisted(() => ({ fail: false, list: [{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }] }));
vi.mock('$lib/api/projects', () => {
  class ProjectsAPI {
    async getProjects() {
      if (orgProjects.fail) throw new Error('Internal Server Error');
      return { projects: orgProjects.list };
    }
    async getProjectDataAvailability() {
      return { logs: [], traces: ['p1', 'p2'], metrics: [] };
    }
  }
  return { ProjectsAPI, projectsAPI: new ProjectsAPI() };
});

const toasts = vi.hoisted(() => ({ withAction: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock('$lib/stores/toast', () => ({
  toastStore: {
    success: toasts.success,
    error: toasts.error,
    info: vi.fn(),
    warning: vi.fn(),
    dismiss: vi.fn(),
    clear: vi.fn(),
    successWithAction: toasts.withAction,
  },
}));
vi.mock('$lib/components/alerts/span/CreateSpanAlertDialog.svelte', async () => ({
  default: (await import('../../../test-stubs/CreateSpanAlertDialog.stub.svelte')).default,
}));

vi.mock('$lib/api/saved-searches', () => ({
  savedSearchesAPI: {
    listViews: vi.fn(),
    createView: vi.fn(),
    updateView: vi.fn(),
  },
}));

vi.mock('$lib/api/traces', () => ({
  tracesAPI: {
    getTraces: vi.fn(),
    getTraceFacets: vi.fn(),
    getTraceVolume: vi.fn(),
    getStats: vi.fn(),
    getFilteredStats: vi.fn(),
    getOperations: vi.fn(),
    getLatencyHistogram: vi.fn(),
    getServices: vi.fn(),
    getServiceMap: vi.fn(),
    getTrace: vi.fn(),
    getTraceSpans: vi.fn(),
    getErrorGroupsByTrace: vi.fn(),
    getSpanLogs: vi.fn(),
    createTracesEventSource: vi.fn(),
    getSpanRank: vi.fn(),
    aggregateSpans: vi.fn(),
    getSpanHeatmap: vi.fn(),
    searchSpans: vi.fn(),
    getSpanAttributeKeys: vi.fn(),
  },
}));

import { render, screen, waitFor, fireEvent, within } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { get } from 'svelte/store';
import { goto } from '$app/navigation';
import { tracesAPI } from '$lib/api/traces';
import { savedSearchesAPI } from '$lib/api/saved-searches';
import { scopeStore } from '$lib/stores/scope';
import { serviceColors } from '$lib/stores/service-colors';
import { shortcutsStore } from '$lib/stores/shortcuts';
import { readTraceListState, traceViewUrl, PAGE_SIZE_STORAGE_KEY } from '$lib/utils/trace-filters';
import { chooseSelectOption } from '$lib/test-utils/select-field';
import { page, setPageUrl } from './test-page-state.svelte';
import TracesExplorer from './TracesExplorer.svelte';

const api = vi.mocked(tracesAPI, true) as any;
const views = vi.mocked(savedSearchesAPI, true) as any;

const ALL_IDS = [
  'traces:focus',
  'traces:next',
  'traces:prev',
  'traces:arrow-down',
  'traces:arrow-up',
  'traces:peek',
  'traces:open',
  'traces:facets',
  'traces:errors',
  'traces:select',
];

function trace(id: string, op = `GET /${id}`) {
  return {
    trace_id: id,
    service_name: 'api',
    root_service_name: 'api',
    root_operation_name: op,
    start_time: '2026-10-22T10:00:00.000Z',
    end_time: '2026-10-22T10:00:01.000Z',
    duration_ms: 120,
    span_count: 3,
    error: false,
  };
}

const bounds = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 30000, 60000];
const histogram = { bounds, counts: bounds.map(() => 2).concat([0]) };
const stats = {
  total_traces: 43,
  total_spans: 20767,
  avg_duration_ms: 5,
  max_duration_ms: 900,
  p95_duration_ms: 476,
  error_count: 3,
  error_rate: 0.07,
};
function op(name: string, service = 'api') {
  return {
    service,
    operation: name,
    count: 10,
    errorCount: 0,
    errorRate: 0,
    avgMs: 1,
    p50Ms: 1,
    p95Ms: 900,
    p99Ms: 950,
    throughputPerMin: 1,
  };
}
const operations = [op('slow'), op('fast'), op('mid'), op('other', 'web')];
const facets = {
  status: { error: 3, ok: 40 },
  services: [
    { value: 'api', count: 30 },
    { value: 'a,b', count: 3 },
    { value: 'web', count: 10 },
  ],
  operations: [{ value: 'GET /t1', count: 9 }],
};
const volume = [
  { time: '2026-10-22T08:00:00.000Z', total: 5, errors: 1 },
  { time: '2026-10-22T09:00:00.000Z', total: 7, errors: 0 },
  { time: '2026-10-22T10:00:00.000Z', total: 3, errors: 2 },
];

function analyzeSpan(id: string) {
  return {
    span_id: id,
    trace_id: `trace-${id}`,
    parent_span_id: null,
    service_name: 'api',
    operation_name: `GET /${id}`,
    start_time: '2026-10-22T10:00:00.000Z',
    end_time: '2026-10-22T10:00:01.000Z',
    duration_ms: 1000,
    kind: 'SERVER',
    status_code: 'OK',
    status_message: null,
    attributes: null,
    resource_attributes: null,
    scope_name: null,
    scope_version: null,
  };
}
function analyzeAggregate() {
  return {
    groups: [
      { values: ['api'], count: 12, errorCount: 1, errorRate: 0.08, avgMs: 5, p50Ms: 4, p95Ms: 9, p99Ms: 12, sumMs: 60, series: [] },
    ],
    totalGroups: 1,
    percentiles: 'exact',
    bucketSeconds: 3600,
  };
}

function many(n: number) {
  return Array.from({ length: n }, (_, i) => ({ value: `svc-${i}`, count: n - i }));
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function lastGotoUrl(): URL {
  const calls = vi.mocked(goto).mock.calls;
  return new URL(String(calls[calls.length - 1][0]), 'http://localhost');
}

const row = (id: string) => document.querySelector<HTMLElement>(`[data-trace-id="${id}"]`);
const settle = () => new Promise((r) => setTimeout(r, 40));
const action = (id: string) => {
  const found = get(shortcutsStore.shortcuts).find((s) => s.id === id);
  if (!found) throw new Error(`shortcut ${id} is not registered`);
  found.action();
};
const registeredIds = () => get(shortcutsStore.shortcuts).map((s) => s.id);

async function loaded(id = 't1') {
  await waitFor(() => expect(row(id)).not.toBeNull());
}

function clearCalls() {
  for (const fn of Object.values(api) as any[]) fn.mockClear();
  vi.mocked(goto).mockClear();
}

const realMatchMedia = window.matchMedia;
function phone(on: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: on && query.includes('max-width'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  phone(false);
  scopeStore.reset();
  serviceColors.reset();
  charts.length = 0;
  try {
    localStorage.clear();
    sessionStorage.clear();
  } catch {
    // ignore
  }
  vi.mocked(goto).mockClear();
  for (const fn of Object.values(api) as any[]) fn.mockReset();
  for (const fn of Object.values(views) as any[]) fn.mockReset();
  api.getTraces.mockResolvedValue({ traces: [trace('t1'), trace('t2'), trace('t3')], total: 3 });
  api.getTraceFacets.mockResolvedValue(facets);
  api.getTraceVolume.mockResolvedValue(volume);
  api.getStats.mockResolvedValue(stats);
  api.getFilteredStats.mockResolvedValue({ ...stats, p95_duration_ms: 321 });
  api.getOperations.mockResolvedValue(operations);
  api.getLatencyHistogram.mockResolvedValue(histogram);
  api.getServices.mockResolvedValue(['api', 'web']);
  api.getServiceMap.mockResolvedValue({ nodes: [], edges: [] });
  api.getTrace.mockImplementation(async (id: string) => trace(id));
  api.getTraceSpans.mockResolvedValue({ spans: [], total: 0 });
  api.getErrorGroupsByTrace.mockResolvedValue([]);
  api.getSpanLogs.mockResolvedValue([]);
  api.getSpanRank.mockResolvedValue({ below: 0, equal: 0, total: 0 });
  api.aggregateSpans.mockResolvedValue(analyzeAggregate());
  api.getSpanHeatmap.mockResolvedValue({ bounds, cells: [], bucketSeconds: 3600 });
  api.searchSpans.mockResolvedValue({ spans: [analyzeSpan('a'), analyzeSpan('b')], total: 2 });
  api.getSpanAttributeKeys.mockResolvedValue([]);
  views.listViews.mockResolvedValue([]);
  setPageUrl('?project=p1&range=24h');
});

afterEach(() => {
  window.matchMedia = realMatchMedia;
});

/** What a click on a view under Traces in the sidebar does to the page. */
function openView(tab: 'traces' | 'operations' | 'map' | 'analyze') {
  page.url = traceViewUrl(page.url, tab);
}

describe('TracesExplorer tabs and stats', () => {
  it('/operations shows the operations table', async () => {
    setPageUrl('/operations?project=p1&range=24h');
    render(TracesExplorer);
    expect(await screen.findByRole('button', { name: 'slow' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Trace filters')).toBeNull();
  });

  it('a legacy ?view=map shows the service map', async () => {
    setPageUrl('?project=p1&range=24h&view=map');
    render(TracesExplorer);
    await waitFor(() => expect(api.getServiceMap).toHaveBeenCalledWith('p1', expect.any(String), expect.any(String)));
    expect(screen.getByRole('heading', { level: 1, name: 'Service map' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Trace filters')).toBeNull();
  });

  it('shows the stats line from the mocks, and no tabs', async () => {
    api.getTraces.mockResolvedValue({ traces: [trace('t1')], total: 43 });
    render(TracesExplorer);
    const line = await screen.findByTestId('traces-stats');
    await waitFor(() => expect(line).toHaveTextContent('43 traces'));
    expect(line).toHaveTextContent('20,767 spans');
    expect(line).toHaveTextContent('p95 476ms');
    expect(line).toHaveTextContent('7.0% errors');
    expect(screen.queryByRole('tablist', { name: 'Trace views' })).toBeNull();
  });

  it('a stats failure still shows the list and offers a retry', async () => {
    api.getStats.mockRejectedValueOnce(new Error('stats down'));
    render(TracesExplorer);
    await loaded();
    expect(await screen.findByText(/Could not load stats/)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Retry stats' }));
    await waitFor(() => expect(screen.getByTestId('traces-stats')).toHaveTextContent('20,767 spans'));
  });

  it('an invalid attr in the URL shows the inline error and does not request the list with it', async () => {
    setPageUrl('?project=p1&range=24h&attr=timeout');
    render(TracesExplorer);
    expect(await screen.findByText(/Free text is not supported/)).toBeInTheDocument();
    await settle();
    expect(api.getTraces).not.toHaveBeenCalled();
  });

  it('a project with zero traces renders the empty state and no failed request', async () => {
    api.getTraces.mockResolvedValue({ traces: [], total: 0 });
    api.getTraceFacets.mockResolvedValue({ status: { error: 0, ok: 0 }, services: [], operations: [] });
    api.getTraceVolume.mockResolvedValue([]);
    api.getStats.mockResolvedValue({ ...stats, total_traces: 0, total_spans: 0, error_rate: 0 });
    api.getOperations.mockResolvedValue([]);
    render(TracesExplorer);
    await waitFor(() => expect(document.body.textContent).toMatch(/No traces yet|Send your first|OpenTelemetry/i));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('TracesExplorer requests', () => {
  it('loads every area of the list for the scoped project, with limit 50 by default, and nothing of the other views', async () => {
    render(TracesExplorer);
    await loaded();
    expect(api.getTraces).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', limit: 50, offset: 0 }));
    await waitFor(() => expect(api.getTraceFacets).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', limit: 20 })));
    expect(api.getTraceVolume).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', from: expect.any(String), to: expect.any(String) }));
    expect(api.getStats).toHaveBeenCalledWith('p1', expect.any(String), expect.any(String), expect.anything());
    expect(api.getLatencyHistogram).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1' }));
    expect(api.getOperations).not.toHaveBeenCalled();
    expect(api.getServiceMap).not.toHaveBeenCalled();
  });

  it.each([
    ['operations', () => api.getOperations, () => [api.getTraces, api.getTraceFacets, api.getTraceVolume, api.getLatencyHistogram, api.getServiceMap]],
    ['map', () => api.getServiceMap, () => [api.getTraces, api.getTraceFacets, api.getTraceVolume, api.getLatencyHistogram, api.getOperations, api.getStats]],
  ])('the %s view asks only for what it shows, also on refresh', async (tab, wanted, unwanted) => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
    setPageUrl(`?project=p1&range=24h&tab=${tab}`);
    render(TracesExplorer);
    await waitFor(() => expect(wanted()).toHaveBeenCalledTimes(1));
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(wanted()).toHaveBeenCalledTimes(2));
    await settle();
    for (const call of unwanted()) expect(call).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('clicking the Error status facet refetches only the list, the facets and the volume', async () => {
    render(TracesExplorer);
    await loaded();
    await waitFor(() => expect(api.getTraceFacets).toHaveBeenCalled());
    await settle();
    clearCalls();
    const rail = within(screen.getByLabelText('Trace filters'));
    await fireEvent.click(rail.getByRole('button', { name: /^Error/ }));
    await waitFor(() => expect(api.getTraces).toHaveBeenCalledTimes(1));
    await settle();
    expect(api.getTraces).toHaveBeenCalledWith(expect.objectContaining({ error: true }));
    expect(api.getTraceFacets).toHaveBeenCalledTimes(1);
    expect(api.getTraceVolume).toHaveBeenCalledTimes(1);
    expect(api.getTraceVolume).toHaveBeenCalledWith(expect.objectContaining({ error: true }));
    expect(api.getOperations).not.toHaveBeenCalled();
    expect(api.getStats).not.toHaveBeenCalled();
    expect(api.getLatencyHistogram).not.toHaveBeenCalled();
  });

  it('changing the service refetches volume, stats and histogram too', async () => {
    render(TracesExplorer);
    await loaded();
    await settle();
    clearCalls();
    const rail = within(screen.getByLabelText('Trace filters'));
    await fireEvent.click(rail.getByTitle('web'));
    await waitFor(() => expect(api.getTraceVolume).toHaveBeenCalledTimes(1));
    await settle();
    expect(api.getTraces).toHaveBeenCalledTimes(1);
    expect(api.getTraceFacets).toHaveBeenCalledTimes(1);
    // Under a filter of the list the totals are those of its traces.
    expect(api.getFilteredStats).toHaveBeenCalledTimes(1);
    expect(api.getStats).not.toHaveBeenCalled();
    expect(api.getLatencyHistogram).toHaveBeenCalledTimes(1);
    expect(api.getOperations).not.toHaveBeenCalled();
    expect(api.getFilteredStats).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', rootService: ['web'] }));
    expect(await screen.findByText(/p95 trace duration 321ms/)).toBeInTheDocument();
  });

  it('opening and stepping the peek does not refetch anything', async () => {
    render(TracesExplorer);
    await loaded();
    await settle();
    clearCalls();
    await fireEvent.click(row('t1')!.querySelector('a[data-trace-link]')!);
    expect(await screen.findByTestId('trace-peek-sheet')).toBeInTheDocument();
    action('traces:next');
    await waitFor(() => expect(lastGotoUrl().searchParams.get('peek')).toBe('t2'));
    await settle();
    for (const name of ['getTraces', 'getTraceFacets', 'getTraceVolume', 'getStats', 'getLatencyHistogram']) {
      expect(api[name], name).not.toHaveBeenCalled();
    }
    // The embedded trace view asks for the operation baseline of its spans; the page's own call has no kinds.
    expect(api.getOperations.mock.calls.filter((c: any[]) => c[0].kinds !== 'all')).toHaveLength(0);
  });

  it('switching tabs back and forth does not refetch the traces tab data', async () => {
    render(TracesExplorer);
    await loaded();
    await settle();
    clearCalls();
    openView('operations');
    openView('traces');
    await settle();
    for (const name of ['getTraces', 'getTraceFacets', 'getTraceVolume', 'getStats', 'getOperations', 'getLatencyHistogram']) {
      expect(api[name], name).not.toHaveBeenCalled();
    }
  });

  it('the page size select sends limit 200 and remembers the choice', async () => {
    render(TracesExplorer);
    await loaded();
    await chooseSelectOption(screen.getByLabelText('Rows per page'), '200');
    await waitFor(() => expect(api.getTraces).toHaveBeenCalledWith(expect.objectContaining({ limit: 200 })));
    expect(localStorage.getItem(PAGE_SIZE_STORAGE_KEY)).toBe('200');
    expect(lastGotoUrl().searchParams.get('size')).toBe('200');
  });

  it('a remembered page size is used when the URL has none', async () => {
    localStorage.setItem(PAGE_SIZE_STORAGE_KEY, '100');
    render(TracesExplorer);
    await waitFor(() => expect(api.getTraces).toHaveBeenCalledWith(expect.objectContaining({ limit: 100 })));
  });

  it('a facet click patches the URL and the chip appears', async () => {
    render(TracesExplorer);
    await loaded();
    const rail = within(screen.getByLabelText('Trace filters'));
    await fireEvent.click(rail.getByTitle('a,b'));
    expect(lastGotoUrl().searchParams.getAll('service')).toEqual(['a,b']);
    expect(await screen.findByText('Service: a,b')).toBeInTheDocument();
    await waitFor(() => expect(api.getTraces).toHaveBeenCalledWith(expect.objectContaining({ rootService: ['a,b'] })));
  });

  it('sends the service values verbatim as separate entries', async () => {
    setPageUrl('?project=p1&range=24h&service=api&service=a%2Cb');
    render(TracesExplorer);
    await waitFor(() => expect(api.getTraces).toHaveBeenCalledWith(expect.objectContaining({ rootService: ['api', 'a,b'] })));
    await waitFor(() => expect(api.getTraceFacets).toHaveBeenCalledWith(expect.objectContaining({ rootService: ['api', 'a,b'] })));
    await waitFor(() => expect(api.getTraceVolume).toHaveBeenCalledWith(expect.objectContaining({ rootService: ['api', 'a,b'] })));
  });

  it('the operation facet requests operationExact', async () => {
    render(TracesExplorer);
    await loaded();
    const rail = within(screen.getByLabelText('Trace filters'));
    await fireEvent.click(await rail.findByTitle('GET /t1'));
    expect(lastGotoUrl().searchParams.get('rootOperation')).toBe('GET /t1');
    await waitFor(() => expect(api.getTraces).toHaveBeenCalledWith(expect.objectContaining({ operationExact: 'GET /t1' })));
    await waitFor(() => expect(api.getTraceFacets).toHaveBeenCalledWith(expect.objectContaining({ operationExact: 'GET /t1' })));
    await waitFor(() => expect(api.getTraceVolume).toHaveBeenCalledWith(expect.objectContaining({ operationExact: 'GET /t1' })));
  });

  it('Show more refetches the facets with limit 100', async () => {
    api.getTraceFacets.mockResolvedValue({ ...facets, services: many(25) });
    render(TracesExplorer);
    await loaded();
    await waitFor(() => expect(api.getTraceFacets).toHaveBeenCalledWith(expect.objectContaining({ limit: 20 })));
    clearCalls();
    await fireEvent.click(await screen.findByRole('button', { name: 'Show more services' }));
    await waitFor(() => expect(api.getTraceFacets).toHaveBeenCalledWith(expect.objectContaining({ limit: 100 })));
    expect(api.getTraces).not.toHaveBeenCalled();
  });

  it('a scope holding two projects makes every request use the first one', async () => {
    scopeStore.set({ projectIds: ['p1', 'p2'], range: { kind: 'preset', preset: '24h' } });
    render(TracesExplorer);
    await loaded();
    await settle();
    const first = (calls: unknown[][], pick: (c: unknown[]) => unknown) => calls.map(pick);
    for (const id of first(api.getTraces.mock.calls, (c) => (c[0] as any).projectId)) expect(id).toBe('p1');
    for (const id of first(api.getTraceFacets.mock.calls, (c) => (c[0] as any).projectId)) expect(id).toBe('p1');
    for (const id of first(api.getTraceVolume.mock.calls, (c) => (c[0] as any).projectId)) expect(id).toBe('p1');
    for (const id of first(api.getStats.mock.calls, (c) => c[0])) expect(id).toBe('p1');
    for (const id of first(api.getOperations.mock.calls, (c) => (c[0] as any).projectId)) expect(id).toBe('p1');
    for (const id of first(api.getLatencyHistogram.mock.calls, (c) => (c[0] as any).projectId)) expect(id).toBe('p1');
    expect(api.getTraces).toHaveBeenCalled();
  });

  it('filters are cleared when the project changes', async () => {
    setPageUrl('?project=p1&range=24h&service=api&rootOperation=GET%20%2Fx&peek=t1');
    render(TracesExplorer);
    await waitFor(() => expect(api.getTraces).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1' })));
    scopeStore.setProjects(['p2']);
    await waitFor(() => {
      const url = lastGotoUrl();
      expect(url.searchParams.has('service')).toBe(false);
      expect(url.searchParams.has('rootOperation')).toBe(false);
      expect(url.searchParams.has('peek')).toBe(false);
    });
  });

  it('a page past the end moves to the last page', async () => {
    setPageUrl('?project=p1&range=24h&page=9');
    api.getTraces.mockResolvedValue({ traces: [], total: 120 });
    render(TracesExplorer);
    await waitFor(() => expect(lastGotoUrl().searchParams.get('page')).toBe('3'));
  });

  it('?traceId=abc0abc0abc0abc0 resolves the project and navigates to the trace detail', async () => {
    setPageUrl('?traceId=abc0abc0abc0abc0');
    api.getTrace.mockImplementation(async (_id: string, pid: string) => {
      if (pid === 'p2') return trace('abc0abc0abc0abc0');
      throw new Error('404');
    });
    render(TracesExplorer);
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/dashboard/traces/abc0abc0abc0abc0?project=p2', { replaceState: true }));
  });

  it('?traceId=abc0abc0abc0abc0 shows the not-found state when no project has the trace', async () => {
    setPageUrl('?traceId=abc0abc0abc0abc0');
    api.getTrace.mockRejectedValue(new Error('404'));
    render(TracesExplorer);
    expect(await screen.findByText('No trace with id abc0abc0abc0abc0 in your projects')).toBeInTheDocument();
  });
});

describe('TracesExplorer stale responses and area errors', () => {
  it('a slow list response for an old filter does not overwrite the newer one', async () => {
    const first = deferred<{ traces: any[]; total: number }>();
    const second = deferred<{ traces: any[]; total: number }>();
    api.getTraces.mockImplementation((q: any) => {
      if (q.rootService?.[0] === 'a') return first.promise;
      if (q.rootService?.[0] === 'b') return second.promise;
      return Promise.resolve({ traces: [], total: 0 });
    });
    render(TracesExplorer);
    setPageUrl('?project=p1&range=24h&service=a');
    await waitFor(() => expect(api.getTraces).toHaveBeenCalledWith(expect.objectContaining({ rootService: ['a'] })));
    setPageUrl('?project=p1&range=24h&service=b');
    await waitFor(() => expect(api.getTraces).toHaveBeenCalledWith(expect.objectContaining({ rootService: ['b'] })));
    second.resolve({ traces: [trace('tb')], total: 1 });
    await waitFor(() => expect(row('tb')).not.toBeNull());
    first.resolve({ traces: [trace('ta')], total: 1 });
    await settle();
    expect(row('ta')).toBeNull();
    expect(row('tb')).not.toBeNull();
  });

  it('a slow facets response for an old filter does not overwrite the newer one', async () => {
    const first = deferred<typeof facets>();
    const second = deferred<typeof facets>();
    api.getTraceFacets.mockImplementation((q: any) => {
      if (q.rootService?.[0] === 'a') return first.promise;
      if (q.rootService?.[0] === 'b') return second.promise;
      return Promise.resolve(facets);
    });
    render(TracesExplorer);
    setPageUrl('?project=p1&range=24h&service=a');
    await waitFor(() => expect(api.getTraceFacets).toHaveBeenCalledWith(expect.objectContaining({ rootService: ['a'] })));
    setPageUrl('?project=p1&range=24h&service=b');
    await waitFor(() => expect(api.getTraceFacets).toHaveBeenCalledWith(expect.objectContaining({ rootService: ['b'] })));
    second.resolve({ ...facets, services: [{ value: 'only-b', count: 1 }] });
    const rail = within(screen.getByLabelText('Trace filters'));
    await rail.findByTitle('only-b');
    first.resolve({ ...facets, services: [{ value: 'only-a', count: 1 }] });
    await settle();
    expect(rail.queryByTitle('only-a')).toBeNull();
    expect(rail.getByTitle('only-b')).toBeInTheDocument();
  });

  it('a slow volume response for an old filter does not overwrite the newer one', async () => {
    const first = deferred<typeof volume>();
    const second = deferred<typeof volume>();
    api.getTraceVolume.mockImplementation((q: any) => {
      if (q.rootService?.[0] === 'a') return first.promise;
      if (q.rootService?.[0] === 'b') return second.promise;
      return Promise.resolve(volume);
    });
    render(TracesExplorer);
    setPageUrl('?project=p1&range=24h&service=a');
    await waitFor(() => expect(api.getTraceVolume).toHaveBeenCalledWith(expect.objectContaining({ rootService: ['a'] })));
    setPageUrl('?project=p1&range=24h&service=b');
    await waitFor(() => expect(api.getTraceVolume).toHaveBeenCalledWith(expect.objectContaining({ rootService: ['b'] })));
    second.resolve(volume.map((b) => ({ ...b, total: 0, errors: 0 })));
    await screen.findByText('No traces in this range');
    first.resolve(volume);
    await settle();
    expect(screen.queryByTestId('trace-volume-chart')).toBeNull();
  });

  it('a facets failure leaves the list and the charts, and Retry reloads the facets', async () => {
    api.getTraceFacets.mockRejectedValueOnce(new Error('facets down'));
    render(TracesExplorer);
    await loaded();
    const rail = within(screen.getByLabelText('Trace filters'));
    expect(await rail.findByText(/facets down/)).toBeInTheDocument();
    expect(row('t1')).not.toBeNull();
    await fireEvent.click(rail.getByRole('button', { name: 'Retry' }));
    await rail.findByTitle('web');
  });

  it('a list failure leaves the rail and the charts, and Retry reloads the list', async () => {
    api.getTraces.mockRejectedValueOnce(new Error('list down'));
    render(TracesExplorer);
    expect(await screen.findByText('Could not load traces')).toBeInTheDocument();
    expect(within(screen.getByLabelText('Trace filters')).getByTitle('web')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await loaded();
  });

  it('the volume follows duration and attributes, and skips an attribute filter that does not parse', async () => {
    setPageUrl('?project=p1&range=24h&minDuration=5&attr=duration%3A%3E500ms');
    const first = render(TracesExplorer);
    await waitFor(() =>
      expect(api.getTraceVolume).toHaveBeenCalledWith(expect.objectContaining({ minDurationMs: 5, attr: 'duration:>500ms' }))
    );
    first.unmount();
    clearCalls();
    setPageUrl('?project=p1&range=24h&attr=-spans%3A%3E3');
    render(TracesExplorer);
    expect(await screen.findByText(/cannot be negated/)).toBeInTheDocument();
    await settle();
    expect(api.getTraceVolume).not.toHaveBeenCalled();
  });

  it('a volume failure leaves the list and Retry reloads the volume', async () => {
    api.getTraceVolume.mockRejectedValueOnce(new Error('volume down'));
    render(TracesExplorer);
    await loaded();
    expect(await screen.findByText(/Could not load the volume chart/)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Retry volume' }));
    await waitFor(() => expect(screen.getByTestId('trace-volume-chart')).toBeInTheDocument());
  });
});

describe('TracesExplorer operations tab', () => {
  it('clicking an operation sets the operation filter, tab and sort but not the service', async () => {
    setPageUrl('/operations?project=p1&range=24h');
    render(TracesExplorer);
    await fireEvent.click(await screen.findByRole('button', { name: 'slow' }));
    const url = lastGotoUrl();
    expect(url.searchParams.get('operation')).toBe('slow');
    expect(url.searchParams.has('tab')).toBe(false);
    expect(url.searchParams.get('sortBy')).toBe('duration');
    expect(url.searchParams.has('sortOrder')).toBe(false);
    expect(url.searchParams.has('service')).toBe(false);
    await waitFor(() =>
      expect(api.getTraces).toHaveBeenCalledWith(expect.objectContaining({ operation: 'slow', sortBy: 'duration', sortOrder: 'desc' })),
    );
  });
});

describe('TracesExplorer charts', () => {
  const chart = (testid: string) => charts.find((c) => c.el.dataset.testid === testid);

  it('a volume bar drag sets a custom scope range', async () => {
    render(TracesExplorer);
    await waitFor(() => expect(chart('trace-volume-chart')?.handlers.brushSelected).toBeTypeOf('function'));
    chart('trace-volume-chart')!.handlers.brushSelected({ batch: [{ areas: [{ coordRange: [0, 1] }] }] });
    const range = get(scopeStore).range;
    expect(range).toEqual({
      kind: 'custom',
      from: '2026-10-22T08:00:00.000Z',
      to: '2026-10-22T10:00:00.000Z',
    });
  });

  it('a histogram drag sets minDuration and maxDuration', async () => {
    render(TracesExplorer);
    await waitFor(() => {
      const histogramChart = charts.find((c) => c.el.dataset.testid !== 'trace-volume-chart' && c.handlers.brushSelected);
      expect(histogramChart).toBeTruthy();
    });
    const h = charts.find((c) => c.el.dataset.testid !== 'trace-volume-chart' && c.handlers.brushSelected)!;
    h.handlers.brushSelected({ batch: [{ areas: [{ coordRange: [7, 8] }] }] });
    const url = lastGotoUrl();
    expect(url.searchParams.get('minDuration')).toBe('100');
    expect(url.searchParams.get('maxDuration')).toBe('500');
  });

  it('builds the duration presets from the histogram percentiles plus one second', async () => {
    render(TracesExplorer);
    await loaded();
    const rail = within(screen.getByLabelText('Trace filters'));
    for (const label of ['> p50', '> p95', '> p99', '> 1s']) {
      expect(await rail.findByRole('button', { name: new RegExp('^' + label) })).toBeInTheDocument();
    }
    await fireEvent.click(rail.getByRole('button', { name: '> 1s' }));
    expect(lastGotoUrl().searchParams.get('minDuration')).toBe('1000');
  });
});

describe('TracesExplorer service colors', () => {
  it('uses the project service list once it arrives after the first render', async () => {
    const services = deferred<string[]>();
    api.getServices.mockReturnValue(services.promise);
    api.getTraces.mockResolvedValue({ traces: [{ ...trace('z1'), root_service_name: 'zeta' }], total: 1 });
    render(TracesExplorer);
    await loaded('z1');
    const dot = () => row('z1')!.querySelector<HTMLElement>('span.rounded-full')!.getAttribute('style');
    const before = dot();
    services.resolve(['alpha', 'zeta']);
    await waitFor(() => expect(dot()).not.toBe(before));
    expect(api.getServices).toHaveBeenCalledWith('p1');
  });
});

describe('TracesExplorer peek', () => {
  it('a row click sets ?peek and renders the sheet', async () => {
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(row('t2')!.querySelector('a[data-trace-link]')!);
    expect(lastGotoUrl().searchParams.get('peek')).toBe('t2');
    expect(await screen.findByTestId('trace-peek-sheet')).toBeInTheDocument();
  });

  it('J and K step to the next and previous trace and update peek', async () => {
    setPageUrl('?project=p1&range=24h&peek=t1');
    render(TracesExplorer);
    await loaded();
    action('traces:next');
    await waitFor(() => expect(lastGotoUrl().searchParams.get('peek')).toBe('t2'));
    action('traces:prev');
    await waitFor(() => expect(lastGotoUrl().searchParams.get('peek')).toBe('t1'));
  });

  it('K on the first row of page 2 loads page 1 and peeks its last row', async () => {
    api.getTraces.mockImplementation(async (q: any) =>
      q.offset === 0
        ? { traces: [trace('a1'), trace('a2')], total: 52 }
        : { traces: [trace('b1'), trace('b2')], total: 52 },
    );
    setPageUrl('?project=p1&range=24h&page=2&peek=b1');
    render(TracesExplorer);
    await loaded('b1');
    action('traces:prev');
    await waitFor(() => expect(lastGotoUrl().searchParams.has('page')).toBe(false));
    await waitFor(() => expect(row('a2')).not.toBeNull());
    await waitFor(() => expect(lastGotoUrl().searchParams.get('peek')).toBe('a2'));
  });

  it('Esc closes the sheet and removes peek', async () => {
    setPageUrl('?project=p1&range=24h&peek=t1');
    render(TracesExplorer);
    await screen.findByTestId('trace-peek-sheet');
    await fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(lastGotoUrl().searchParams.has('peek')).toBe(false));
  });

  it('o opens the full page and the remembered list state has no peek', async () => {
    setPageUrl('?project=p1&range=24h&status=errors&peek=t2');
    render(TracesExplorer);
    await loaded('t2');
    action('traces:open');
    await waitFor(() => expect(lastGotoUrl().pathname).toBe('/dashboard/traces/t2'));
    const remembered = readTraceListState();
    expect(remembered).toContain('status=errors');
    expect(remembered).not.toContain('peek');
  });

  it('a peek on a deleted trace shows the inline message and J still works', async () => {
    api.getTrace.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    setPageUrl('?project=p1&range=24h&peek=gone');
    render(TracesExplorer);
    expect(await screen.findByText('This trace is no longer available')).toBeInTheDocument();
    action('traces:next');
    await waitFor(() => expect(lastGotoUrl().searchParams.get('peek')).toBe('t1'));
  });

  it('the span panel filter action sets the attribute filter and closes the peek', async () => {
    api.getTraceSpans.mockResolvedValue({
      spans: [
        {
          span_id: 's1',
          trace_id: 't1',
          parent_span_id: null,
          service_name: 'api',
          operation_name: 'checkout',
          start_time: '2026-10-22T10:00:00.000Z',
          end_time: '2026-10-22T10:00:01.000Z',
          duration_ms: 1000,
          kind: 'SERVER',
          status_code: 'OK',
          status_message: null,
          attributes: { 'http.method': 'GET' },
          events: null,
          links: null,
          resource_attributes: null,
          scope_name: null,
          scope_version: null,
        },
      ],
      total: 1,
    });
    setPageUrl('?project=p1&range=24h&peek=t1');
    render(TracesExplorer);
    await screen.findByTestId('trace-peek-sheet');
    await waitFor(() => expect(document.querySelector('[data-span-row]')).not.toBeNull());
    await fireEvent.click(document.querySelector('[data-span-row]') as HTMLElement);
    await fireEvent.click((await screen.findAllByLabelText('Filter by http.method'))[0]);
    await waitFor(() => {
      const url = lastGotoUrl();
      expect(url.searchParams.get('attr')).toBe('http.method:GET');
      expect(url.searchParams.has('peek')).toBe(false);
    });
  });
});

describe('TracesExplorer on a phone', () => {
  beforeEach(() => phone(true));

  it('a row tap leaves the navigation to the card link and renders no sheet', async () => {
    setPageUrl('?project=p1&range=24h&peek=t1');
    const stop = (e: Event) => e.preventDefault();
    document.addEventListener('click', stop);
    try {
      render(TracesExplorer);
      await waitFor(() => expect(document.querySelector('[data-trace-link]')).not.toBeNull());
      expect(screen.queryByTestId('trace-peek-sheet')).toBeNull();
      vi.mocked(goto).mockClear();
      await fireEvent.click(document.querySelector('[data-trace-link]')!);
      expect(goto).not.toHaveBeenCalled();
      expect(readTraceListState()).not.toBeNull();
      expect(readTraceListState()).not.toContain('peek');
    } finally {
      document.removeEventListener('click', stop);
    }
  });

  it('fetches the histogram and the volume, and shows a Filters button with the filter count', async () => {
    setPageUrl('?project=p1&range=24h&status=errors');
    render(TracesExplorer);
    await waitFor(() => expect(api.getLatencyHistogram).toHaveBeenCalled());
    await waitFor(() => expect(api.getTraceVolume).toHaveBeenCalled());
    const button = await screen.findByRole('button', { name: /Filters/ });
    expect(within(button).getByTestId('filters-count')).toHaveTextContent('1');
    expect(screen.queryByLabelText('Trace filters')).toBeNull();
    await fireEvent.click(button);
    expect(await screen.findByLabelText('Trace filters')).toBeInTheDocument();
  });
});

describe('TracesExplorer live tail', () => {
  function fakeSource() {
    return { close: vi.fn(), onmessage: null as null | ((e: { data: string }) => void), onerror: null };
  }

  it('prepends an incoming trace and marks it fresh', async () => {
    const es = fakeSource();
    api.createTracesEventSource.mockResolvedValue(es);
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(screen.getByRole('switch', { name: /Live tail/ }));
    await waitFor(() => expect(es.onmessage).toBeTypeOf('function'));
    es.onmessage!({ data: JSON.stringify({ type: 'trace', data: trace('live1') }) });
    await waitFor(() => expect(row('live1')).not.toBeNull());
    expect(row('live1')!.className).toContain('animate-in');
    expect(row('t1')!.className).not.toContain('animate-in');
    expect(document.querySelector('[data-trace-row]')!.getAttribute('data-trace-id')).toBe('live1');
  });

  it('turns off, and says why, when the server gives up on slow filters', async () => {
    const es = fakeSource();
    api.createTracesEventSource.mockResolvedValue(es);
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(screen.getByRole('switch', { name: /Live tail/ }));
    await waitFor(() => expect(es.onmessage).toBeTypeOf('function'));
    es.onmessage!({ data: JSON.stringify({ type: 'stopped', reason: 'These filters take too long to read.' }) });
    expect(await screen.findByRole('alert')).toHaveTextContent('take too long');
    expect(screen.getByRole('switch', { name: /Live tail/ })).not.toBeChecked();
    expect(es.close).toHaveBeenCalled();
    expect(api.createTracesEventSource).toHaveBeenCalledTimes(1);
  });

  it('turns the refresh control off while live', async () => {
    api.createTracesEventSource.mockResolvedValue(fakeSource());
    render(TracesExplorer);
    await loaded();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
    await fireEvent.click(screen.getByRole('switch', { name: /Live tail/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Auto-refresh options' })).toBeDisabled();
  });

  it('streams under the filters of the list', async () => {
    api.createTracesEventSource.mockResolvedValue(fakeSource());
    setPageUrl('?project=p1&range=24h&operation=slow&attr=a%3Ab&touches=db-client');
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(screen.getByRole('switch', { name: /Live tail/ }));
    await waitFor(() =>
      expect(api.createTracesEventSource).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'slow', attr: 'a:b', touches: ['db-client'] }),
      ),
    );
  });

  it('says in words why it is off under another order, and offers the way back', async () => {
    setPageUrl('?project=p1&range=24h&sortBy=duration');
    render(TracesExplorer);
    await loaded();
    const live = screen.getByRole('switch', { name: /Live tail/ });
    expect(live).toBeDisabled();
    expect(live).toHaveAccessibleDescription('Live tail needs the newest first order.');
    await fireEvent.click(screen.getByRole('button', { name: 'Sort newest first' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: /Live tail/ })).toBeEnabled());
  });
});

describe('TracesExplorer saved views', () => {
  const saved = (over: Record<string, unknown> = {}) => ({
    id: 'v1',
    name: 'Errors this week',
    visibility: 'private',
    createdBy: 'u1',
    state: { services: ['api'], status: 'errors', range: '7d' },
    ...over,
  });

  it('?view=<id> applies the view state and its range', async () => {
    views.listViews.mockResolvedValue([saved()]);
    setPageUrl('?project=p1&range=24h&view=v1');
    render(TracesExplorer);
    await waitFor(() => {
      const url = lastGotoUrl();
      expect(url.searchParams.getAll('service')).toEqual(['api']);
      expect(url.searchParams.get('status')).toBe('errors');
      expect(url.searchParams.get('view')).toBe('v1');
    });
    expect(get(scopeStore).range).toEqual({ kind: 'preset', preset: '7d' });
  });

  it('an unknown view id is dropped from the URL', async () => {
    views.listViews.mockResolvedValue([saved()]);
    setPageUrl('?project=p1&range=24h&view=nope');
    render(TracesExplorer);
    await waitFor(() => expect(lastGotoUrl().searchParams.has('view')).toBe(false));
  });
});

describe('TracesExplorer shortcuts', () => {
  it('registers every id in the traces scope and removes only its own on destroy', async () => {
    const { unmount } = render(TracesExplorer);
    await loaded();
    for (const id of ALL_IDS) expect(registeredIds()).toContain(id);
    expect(get(shortcutsStore.shortcuts).filter((s) => ALL_IDS.includes(s.id)).every((s) => s.scope === 'traces')).toBe(true);
    shortcutsStore.register({ id: 'trace-detail:other', combo: 'x', label: 'x', scope: 'traces', category: 'actions', action: () => {} });
    unmount();
    expect(registeredIds()).toContain('trace-detail:other');
    for (const id of ALL_IDS) expect(registeredIds()).not.toContain(id);
    shortcutsStore.unregister('trace-detail:other');
  });

  it('/ focuses the query bar, j moves the focus and e toggles the errors filter', async () => {
    render(TracesExplorer);
    await loaded();
    action('traces:focus');
    expect(document.activeElement?.id).toBe('trace-query-input');
    action('traces:next');
    await waitFor(() => expect(row('t1')).toHaveAttribute('data-focused'));
    action('traces:next');
    await waitFor(() => expect(row('t2')).toHaveAttribute('data-focused'));
    action('traces:prev');
    await waitFor(() => expect(row('t1')).toHaveAttribute('data-focused'));
    action('traces:errors');
    expect(lastGotoUrl().searchParams.get('status')).toBe('errors');
  });

  it('enter peeks the focused row', async () => {
    render(TracesExplorer);
    await loaded();
    action('traces:next');
    await waitFor(() => expect(row('t1')).toHaveAttribute('data-focused'));
    action('traces:peek');
    expect(lastGotoUrl().searchParams.get('peek')).toBe('t1');
  });

  it('f toggles the rail and the choice persists', async () => {
    const first = render(TracesExplorer);
    await loaded();
    expect(screen.getByLabelText('Trace filters')).toBeInTheDocument();
    action('traces:facets');
    expect(await screen.findByRole('button', { name: 'Expand facets' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Service' })).toBeNull();
    expect(localStorage.getItem('logtide_traces_rail')).toBeTruthy();
    first.unmount();
    render(TracesExplorer);
    await loaded();
    expect(screen.queryByRole('heading', { name: 'Service' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Expand facets' }));
    expect(await screen.findByRole('heading', { name: 'Service' })).toBeInTheDocument();
  });

  it('unregisters the keys the peek view shares while a peek is open and registers them again after', async () => {
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(row('t1')!.querySelector('a[data-trace-link]')!);
    await screen.findByTestId('trace-peek-sheet');
    for (const id of ['traces:focus', 'traces:facets', 'traces:errors', 'traces:select']) {
      expect(registeredIds()).not.toContain(id);
    }
    for (const id of ['traces:next', 'traces:prev', 'traces:peek', 'traces:open']) {
      expect(registeredIds()).toContain(id);
    }
    await fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(registeredIds()).toContain('traces:focus'));
    for (const id of ALL_IDS) expect(registeredIds()).toContain(id);
  });

  it('the Refresh button reloads every area', async () => {
    render(TracesExplorer);
    await loaded();
    await settle();
    clearCalls();
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(api.getTraces).toHaveBeenCalledTimes(1));
    expect(api.getTraceFacets).toHaveBeenCalledTimes(1);
    expect(api.getTraceVolume).toHaveBeenCalledTimes(1);
    expect(api.getStats).toHaveBeenCalledTimes(1);
  });

  it('the Refresh button reloads the Operations tab too', async () => {
    setPageUrl('/operations?project=p1&range=24h');
    render(TracesExplorer);
    await waitFor(() => expect(api.getOperations).toHaveBeenCalled());
    await settle();
    clearCalls();
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(api.getOperations).toHaveBeenCalledTimes(1));
  });
});

describe('TracesExplorer export', () => {
  it('exports every matching trace, not only the loaded page, with the settings of the dialog', async () => {
    const blobs: Blob[] = [];
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (b: Blob) => (blobs.push(b), 'blob:x'), revokeObjectURL: () => {} }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      const row = (i: number) => ({ ...trace(`t${i}`), root_operation_name: i === 0 ? '=cmd()' : 'GET /a, b' });
      api.getTraces.mockImplementation(async (q: { limit: number; offset: number }) => ({
        traces: Array.from({ length: Math.max(0, Math.min(q.limit, 250 - q.offset)) }, (_, i) => row(q.offset + i)),
        total: 250,
      }));
      render(TracesExplorer);
      await loaded();
      await fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      await fireEvent.click(await screen.findByRole('button', { name: 'Export' }));
      const dialog = await screen.findByRole('dialog', { name: 'Export traces' });
      await fireEvent.click(within(dialog).getByRole('button', { name: 'CSV' }));
      await fireEvent.click(within(dialog).getByRole('button', { name: 'Export 250 traces' }));
      await waitFor(() => expect(blobs).toHaveLength(1));
      const lines = (await blobs[0].text()).split('\n');
      expect(lines).toHaveLength(251);
      expect(lines[0]).toBe('Time,Project,Service,Operation,Duration (ms),Spans,Status,Trace ID');
      expect(lines[1]).toContain("'=cmd()");
      expect(lines[2]).toContain('"GET /a, b"');
    } finally {
      click.mockRestore();
    }
  });

  it('creates an alert from the filters of the list', async () => {
    setPageUrl('?project=p1&range=24h&service=api');
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Create alert' }));
    const d = await screen.findByTestId('span-dialog');
    expect(JSON.parse(d.getAttribute('data-seed')!)).toEqual({
      measure: 'p95Ms',
      filters: { service: ['api'], kind: ['SERVER', 'CONSUMER'] },
      groupBy: [],
    });
  });
});

describe('TracesExplorer clearing filters', () => {
  const noParams = (url: URL) => {
    for (const key of ['service', 'status', 'attr', 'view', 'operation', 'rootOperation', 'minDuration', 'maxDuration']) {
      expect(url.searchParams.has(key), key).toBe(false);
    }
  };

  it('Clear all in the query bar clears the filters, the attribute filter and the active view', async () => {
    views.listViews.mockResolvedValue([
      { id: 'v1', name: 'Mine', visibility: 'private', createdBy: 'u1', state: { services: ['api'], status: 'errors', attr: 'a:b' } },
    ]);
    setPageUrl('?project=p1&range=24h&view=v1');
    render(TracesExplorer);
    await screen.findByText('Errors only');
    await waitFor(() => expect(lastGotoUrl().searchParams.get('attr')).toBe('a:b'));
    await fireEvent.click(await screen.findByRole('button', { name: 'Clear all' }));
    await waitFor(() => noParams(lastGotoUrl()));
  });

  it('Clear filters in the empty table state clears the filters too', async () => {
    api.getTraces.mockResolvedValue({ traces: [], total: 0 });
    setPageUrl('?project=p1&range=24h&service=api&status=errors&attr=a%3Ab&operation=slow');
    render(TracesExplorer);
    await fireEvent.click(await screen.findByRole('button', { name: 'Clear filters' }));
    await waitFor(() => noParams(lastGotoUrl()));
  });
});

describe('TracesExplorer counts and tabs', () => {
  it('says that Operations covers all services when several are selected', async () => {
    setPageUrl('?project=p1&range=24h&service=api&service=web');
    render(TracesExplorer);
    await loaded();
    expect(screen.queryByTestId('operations-all-services')).toBeNull();
    openView('operations');
    expect(await screen.findByTestId('operations-all-services')).toHaveTextContent(/All services/);
  });

  it('e and o do nothing on the Operations tab', async () => {
    setPageUrl('/operations?project=p1&range=24h&peek=t1');
    render(TracesExplorer);
    await screen.findByRole('button', { name: 'slow' });
    vi.mocked(goto).mockClear();
    action('traces:errors');
    action('traces:open');
    action('traces:next');
    action('traces:facets');
    expect(goto).not.toHaveBeenCalled();
  });

  it('a pasted trace id remembers the list state before it navigates', async () => {
    setPageUrl('?project=p1&range=24h&status=errors');
    render(TracesExplorer);
    await loaded();
    await fireEvent.input(screen.getByLabelText('Trace id'), { target: { value: 'abc123' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Go' }));
    await waitFor(() => expect(lastGotoUrl().pathname).toBe('/dashboard/traces/abc123'));
    expect(readTraceListState()).toContain('status=errors');
  });
});


describe('TracesExplorer Enter on controls', () => {
  beforeEach(() => {
    shortcutsStore.install();
    api.getTraces.mockResolvedValue({ traces: [trace('t1'), trace('t2'), trace('t3')], total: 120 });
  });
  afterEach(() => {
    shortcutsStore.uninstall();
  });

  function enter(el: Element) {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    return event;
  }

  async function ready() {
    render(TracesExplorer);
    await loaded();
    await settle();
    // A focused row is what the shortcut would peek, so a hijacked Enter shows up as a peek.
    action('traces:next');
    await waitFor(() => expect(row('t1')).toHaveAttribute('data-focused'));
    vi.mocked(goto).mockClear();
  }

  const expectUntouched = (event: KeyboardEvent) => {
    expect(event.defaultPrevented).toBe(false);
    expect(goto).not.toHaveBeenCalled();
  };

  it('leaves Enter alone on a toolbar button', async () => {
    await ready();
    expectUntouched(enter(screen.getByRole('button', { name: 'Go' })));
  });

  it('leaves Enter alone on a facet button', async () => {
    await ready();
    const rail = within(screen.getByLabelText('Trace filters'));
    expectUntouched(enter(rail.getByTitle('web')));
  });

  it('leaves Enter alone on a pagination button', async () => {
    await ready();
    expectUntouched(enter(screen.getByRole('button', { name: 'Next' })));
  });

  it('leaves Enter alone on the link of a row', async () => {
    await ready();
    expectUntouched(enter(row('t2')!.querySelector('a[data-trace-link]')!));
  });

  it('still peeks the focused row when the focus is on the page body', async () => {
    await ready();
    const event = enter(document.body);
    expect(event.defaultPrevented).toBe(true);
    expect(lastGotoUrl().searchParams.get('peek')).toBe('t1');
  });

  it('peeks the row that has the keyboard focus itself', async () => {
    await ready();
    const event = enter(row('t1')!);
    expect(event.defaultPrevented).toBe(true);
    expect(lastGotoUrl().searchParams.get('peek')).toBe('t1');
  });
});

describe('TracesExplorer live tail filters', () => {
  function fakeSource() {
    return { close: vi.fn(), onmessage: null as null | ((e: { data: string }) => void), onerror: null };
  }
  const send = (es: ReturnType<typeof fakeSource>, id: string) =>
    es.onmessage!({ data: JSON.stringify({ type: 'trace', data: trace(id) }) });
  const liveSwitch = () => screen.getByRole('switch', { name: /Live tail/ });

  it('sends the same filters as the list: repeated rootService, durations, root operation and status', async () => {
    const es = fakeSource();
    api.createTracesEventSource.mockResolvedValue(es);
    setPageUrl('?project=p1&range=24h&service=a%2Cb&service=web&minDuration=200&maxDuration=900&rootOperation=GET%20%2Fx&status=errors');
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(liveSwitch());
    await waitFor(() => expect(api.createTracesEventSource).toHaveBeenCalledTimes(1));
    expect(api.createTracesEventSource).toHaveBeenCalledWith({
      projectId: 'p1',
      rootService: ['a,b', 'web'],
      error: true,
      minDurationMs: 200,
      maxDurationMs: 900,
      operationExact: 'GET /x',
    });
    const [filters] = api.createTracesEventSource.mock.calls[0];
    expect(filters).not.toHaveProperty('service');
  });

  it('restarts the stream when a duration changes', async () => {
    const first = fakeSource();
    const second = fakeSource();
    api.createTracesEventSource.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(liveSwitch());
    await waitFor(() => expect(first.onmessage).toBeTypeOf('function'));
    setPageUrl('?project=p1&range=24h&minDuration=500');
    await waitFor(() => expect(api.createTracesEventSource).toHaveBeenCalledTimes(2));
    expect(first.close).toHaveBeenCalled();
    expect(api.createTracesEventSource).toHaveBeenLastCalledWith(expect.objectContaining({ minDurationMs: 500 }));
  });

  it('stays available with a root operation or a duration filter', async () => {
    setPageUrl('?project=p1&range=24h&rootOperation=GET%20%2Fx&minDuration=5');
    render(TracesExplorer);
    await loaded();
    expect(liveSwitch()).not.toBeDisabled();
  });

  it('on a stream error closes it, asks for a new ticket and shows the retrying state', async () => {
    const first = fakeSource() as ReturnType<typeof fakeSource> & { onerror: null | (() => void) };
    const second = fakeSource();
    api.createTracesEventSource.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(liveSwitch());
    await waitFor(() => expect(first.onerror).toBeTypeOf('function'));
    first.onerror!();
    expect(first.close).toHaveBeenCalled();
    expect(await screen.findByTestId('live-tail-retrying')).toHaveTextContent('Disconnected, retrying');
    await waitFor(() => expect(api.createTracesEventSource).toHaveBeenCalledTimes(2), { timeout: 4000 });
    await waitFor(() => expect(second.onmessage).toBeTypeOf('function'));
    (second as any).onopen?.();
    await waitFor(() => expect(screen.queryByTestId('live-tail-retrying')).toBeNull());
    send(second, 'after-retry');
    await waitFor(() => expect(row('after-retry')).not.toBeNull());
  });

  it('keeps retrying when requesting the ticket fails', async () => {
    const es = fakeSource();
    api.createTracesEventSource.mockRejectedValueOnce(new Error('network')).mockResolvedValue(es);
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(liveSwitch());
    expect(await screen.findByTestId('live-tail-retrying')).toBeInTheDocument();
    await waitFor(() => expect(api.createTracesEventSource).toHaveBeenCalledTimes(2), { timeout: 4000 });
  });

  it('shows the truncation note when the operations list is full', async () => {
    api.getOperations.mockResolvedValue(Array.from({ length: 200 }, (_, i) => op(`op${i}`)));
    setPageUrl('/operations?project=p1&range=24h');
    render(TracesExplorer);
    expect(await screen.findByTestId('operations-truncated')).toHaveTextContent('Top 200 operations by request count');
    expect(api.getOperations).toHaveBeenCalledWith(expect.objectContaining({ limit: 200 }));
  });

  it('keeps at most the live row limit', async () => {
    const es = fakeSource();
    api.createTracesEventSource.mockResolvedValue(es);
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(liveSwitch());
    await waitFor(() => expect(es.onmessage).toBeTypeOf('function'));
    for (let i = 0; i < 130; i++) send(es, `live${i}`);
    await waitFor(() => expect(row('live129')).not.toBeNull());
    expect(document.querySelectorAll('[data-trace-row]').length).toBe(100);
    expect(row('live29')).toBeNull();
    expect(row('live30')).not.toBeNull();
  });

  it('highlights only a bounded number of new rows, and drops the highlight once it has played', async () => {
    localStorage.setItem('logtide_traces_livetail_limit', '500');
    const es = fakeSource();
    api.createTracesEventSource.mockResolvedValue(es);
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(liveSwitch());
    await waitFor(() => expect(es.onmessage).toBeTypeOf('function'));
    for (let i = 0; i < 250; i++) send(es, `live${i}`);
    // Render before any timer can run: on a busy machine the 400 ms highlight could already be over.
    flushSync();
    expect(row('live249')).not.toBeNull();
    const fresh = () => document.querySelectorAll('[data-trace-row].animate-in').length;
    expect(fresh()).toBeGreaterThan(0);
    expect(fresh()).toBeLessThanOrEqual(100);
    await waitFor(() => expect(fresh()).toBe(0), { timeout: 15000 });
    expect(document.querySelectorAll('[data-trace-row]').length).toBe(253);
  }, 30000);

  it('clamps a stored limit above the largest choice', async () => {
    localStorage.setItem('logtide_traces_livetail_limit', '5000');
    const es = fakeSource();
    api.createTracesEventSource.mockResolvedValue(es);
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(liveSwitch());
    expect(await screen.findByRole('combobox', { name: 'Live tail limit' })).toHaveTextContent('1,000');
  });
});

describe('TracesExplorer stats line', () => {
  it('with one service selected the trace count and error rate follow the list, not the first-span count', async () => {
    setPageUrl('?project=p1&range=24h&service=api');
    api.getTraces.mockResolvedValue({ traces: [trace('t1')], total: 43 });
    api.getStats.mockResolvedValue({ ...stats, total_traces: 87, total_spans: 5000, p95_duration_ms: 999, error_rate: 0.5 });
    render(TracesExplorer);
    const line = await screen.findByTestId('traces-stats');
    await waitFor(() => expect(line).toHaveTextContent('43 traces'));
    expect(line).toHaveTextContent('7.0% errors');
    expect(line).not.toHaveTextContent('87');
    // Spans and p95 are those of the listed traces, never of the first-span count.
    await waitFor(() => expect(line).toHaveTextContent('p95 trace duration 321ms'));
    expect(line).not.toHaveTextContent('5,000 spans');
    expect(line).not.toHaveTextContent('999');
  });

  it('with a status filter counts only that status, with spans and p95 of those traces', async () => {
    setPageUrl('?project=p1&range=24h&status=errors');
    api.getTraces.mockResolvedValue({ traces: [trace('t1')], total: 3 });
    render(TracesExplorer);
    const line = await screen.findByTestId('traces-stats');
    await waitFor(() => expect(line).toHaveTextContent('3 traces'));
    expect(line).not.toHaveTextContent('43 traces');
    expect(line).toHaveTextContent('100.0% errors');
    await waitFor(() => expect(line).toHaveTextContent('p95 trace duration 321ms'));
    expect(api.getFilteredStats).toHaveBeenLastCalledWith(expect.objectContaining({ error: true }));
  });

  it('shows spans and p95 again without a service filter', async () => {
    api.getTraces.mockResolvedValue({ traces: [trace('t1')], total: 43 });
    render(TracesExplorer);
    const line = await screen.findByTestId('traces-stats');
    await waitFor(() => expect(line).toHaveTextContent('20,767 spans'));
    expect(line).toHaveTextContent('p95 476ms');
  });

  it('on the Operations tab, where no facets are fetched, uses the stats endpoint for every number', async () => {
    setPageUrl('/operations?project=p1&range=24h');
    render(TracesExplorer);
    const line = await screen.findByTestId('traces-stats');
    await waitFor(() => expect(line).toHaveTextContent('20,767 spans'));
    expect(api.getTraceFacets).not.toHaveBeenCalled();
  });
});

describe('TracesExplorer service map and operations click-through', () => {
  // The map component observes its container; jsdom has no ResizeObserver.
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('View operations on the map opens the Operations tab scoped to that service, with no root service filter', async () => {
    setPageUrl('/service-map?project=p1&range=24h');
    api.getServiceMap.mockResolvedValue({
      nodes: [{ id: '1', name: 'payments-worker', callCount: 10, errorRate: 0, avgLatencyMs: 12, p95LatencyMs: 30, totalCalls: 10 }],
      edges: [],
    });
    render(TracesExplorer);
    await fireEvent.click(await screen.findByRole('button', { name: /^payments-worker/ }));
    await fireEvent.click(await screen.findByRole('button', { name: 'View operations' }));
    const url = lastGotoUrl();
    expect(url.pathname).toBe('/dashboard/traces/operations');
    expect(url.searchParams.has('tab')).toBe(false);
    // Another view is another page: Back returns to the map.
    expect(vi.mocked(goto).mock.calls.at(-1)![1]).toMatchObject({ replaceState: false });
    expect(url.searchParams.get('opService')).toBe('payments-worker');
    expect(url.searchParams.has('service')).toBe(false);
    await waitFor(() =>
      expect(api.getOperations).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', service: 'payments-worker' })),
    );
    await waitFor(() =>
      expect(api.getStats).toHaveBeenCalledWith('p1', expect.any(String), expect.any(String), expect.objectContaining({ service: 'payments-worker' })),
    );
    await waitFor(() => expect(api.getTraces).not.toHaveBeenCalledWith(expect.objectContaining({ rootService: expect.anything() })));
  });

  it('opService in the URL of the Traces tab does not scope the stats or the histogram', async () => {
    setPageUrl('?project=p1&range=24h&tab=traces&opService=payments-worker');
    render(TracesExplorer);
    await waitFor(() => expect(api.getStats).toHaveBeenCalled());
    await waitFor(() => expect(api.getLatencyHistogram).toHaveBeenCalled());
    for (const call of api.getStats.mock.calls) expect(call[3]?.service).toBeUndefined();
    for (const call of api.getLatencyHistogram.mock.calls) expect(JSON.stringify(call)).not.toContain('payments-worker');
  });

  it('opService never reaches the list, facets or volume', async () => {
    setPageUrl('/operations?project=p1&range=24h&opService=payments-worker');
    render(TracesExplorer);
    await screen.findByRole('button', { name: 'slow' });
    openView('traces');
    await waitFor(() => expect(api.getTraceFacets).toHaveBeenCalled());
    for (const call of [...api.getTraces.mock.calls, ...api.getTraceFacets.mock.calls, ...api.getTraceVolume.mock.calls]) {
      expect(call[0]).not.toHaveProperty('rootService');
      expect(call[0]).not.toHaveProperty('opService');
    }
  });

  it('clicking an operation clears opService and a leftover service filter, and sets no service', async () => {
    setPageUrl('/operations?project=p1&range=24h&opService=payments-worker&service=checkout');
    render(TracesExplorer);
    await fireEvent.click(await screen.findByRole('button', { name: 'slow' }));
    const url = lastGotoUrl();
    expect(url.searchParams.get('operation')).toBe('slow');
    expect(url.searchParams.has('opService')).toBe(false);
    expect(url.searchParams.has('service')).toBe(false);
    expect(url.searchParams.has('tab')).toBe(false);
    await waitFor(() => expect(api.getTraces).toHaveBeenCalledWith(expect.objectContaining({ operation: 'slow' })));
    expect(api.getTraces).not.toHaveBeenLastCalledWith(expect.objectContaining({ rootService: expect.anything() }));
  });

  it('leaving the Operations tab drops opService', async () => {
    setPageUrl('/operations?project=p1&range=24h&opService=payments-worker');
    render(TracesExplorer);
    await screen.findByRole('button', { name: 'slow' });
    openView('traces');
    expect(page.url.searchParams.has('opService')).toBe(false);
  });

  it('shows which service the Operations tab is scoped to and offers all services', async () => {
    setPageUrl('/operations?project=p1&range=24h&opService=payments-worker');
    render(TracesExplorer);
    await screen.findByRole('button', { name: 'slow' });
    expect(screen.getByTestId('operations-scope')).toHaveTextContent('payments-worker');
    await fireEvent.click(screen.getByRole('button', { name: 'Show all services' }));
    expect(lastGotoUrl().searchParams.has('opService')).toBe(false);
  });
});

describe('TracesExplorer arrow keys and the table tab stop', () => {
  beforeEach(() => {
    shortcutsStore.install();
  });
  afterEach(() => {
    shortcutsStore.uninstall();
  });

  function key(el: Element, k: string) {
    const event = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    return event;
  }

  it('ArrowDown and ArrowUp move the focused row like j and k, while the focus is in the list', async () => {
    render(TracesExplorer);
    await loaded();
    row('t1')!.focus();
    await waitFor(() => expect(row('t1')).toHaveAttribute('data-focused'));
    const down = key(row('t1')!, 'ArrowDown');
    expect(down.defaultPrevented).toBe(true);
    await waitFor(() => expect(row('t2')).toHaveAttribute('data-focused'));
    key(row('t2')!, 'ArrowUp');
    await waitFor(() => expect(row('t1')).toHaveAttribute('data-focused'));
  });

  it('arrows on a link or button inside a row step the rows too', async () => {
    render(TracesExplorer);
    await loaded();
    key(row('t1')!.querySelector('a')!, 'ArrowDown');
    await waitFor(() => expect(row('t1')).toHaveAttribute('data-focused'));
  });

  it('arrows on the page body keep scrolling the page', async () => {
    render(TracesExplorer);
    await loaded();
    expect(key(document.body, 'ArrowDown').defaultPrevented).toBe(false);
    expect(row('t1')).not.toHaveAttribute('data-focused');
  });

  it('arrows keep their native job inside controls, inputs and the peek sheet', async () => {
    render(TracesExplorer);
    await loaded();
    expect(key(screen.getByRole('button', { name: 'Go' }), 'ArrowDown').defaultPrevented).toBe(false);
    expect(key(screen.getByLabelText('Trace id'), 'ArrowDown').defaultPrevented).toBe(false);
    expect(row('t1')).not.toHaveAttribute('data-focused');
  });

  it('with the native focus on a row the arrows move the native focus too', async () => {
    render(TracesExplorer);
    await loaded();
    row('t1')!.focus();
    await waitFor(() => expect(row('t1')).toHaveAttribute('data-focused'));
    key(row('t1')!, 'ArrowDown');
    await waitFor(() => expect(document.activeElement).toBe(row('t2')));
    expect(row('t2')).toHaveAttribute('tabindex', '0');
    expect(row('t1')).toHaveAttribute('tabindex', '-1');
  });

  it('the first row is the one tab stop before anything is focused', async () => {
    render(TracesExplorer);
    await loaded();
    expect(Array.from(document.querySelectorAll('[data-trace-row]')).filter((r) => r.getAttribute('tabindex') === '0').map((r) => r.getAttribute('data-trace-id'))).toEqual(['t1']);
  });

  it('is registered with the other list shortcuts and removed on destroy', async () => {
    const { unmount } = render(TracesExplorer);
    await loaded();
    expect(registeredIds()).toContain('traces:arrow-down');
    expect(registeredIds()).toContain('traces:arrow-up');
    unmount();
    expect(registeredIds()).not.toContain('traces:arrow-down');
    expect(registeredIds()).not.toContain('traces:arrow-up');
  });
});

describe('TracesExplorer peek focus', () => {
  it('Escape gives the focus to the row of the trace that was being viewed', async () => {
    setPageUrl('?project=p1&range=24h&peek=t1');
    render(TracesExplorer);
    await screen.findByTestId('trace-peek-sheet');
    await loaded('t2');
    action('traces:next');
    await waitFor(() => expect(lastGotoUrl().searchParams.get('peek')).toBe('t2'));
    await fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(lastGotoUrl().searchParams.has('peek')).toBe(false));
    await waitFor(() => expect(document.activeElement).toBe(row('t2')));
  });
});

describe('TracesExplorer analyze tab', () => {
  const spanCalls = () => ({
    aggregate: api.aggregateSpans.mock.calls.length,
    heatmap: api.getSpanHeatmap.mock.calls.length,
    list: api.searchSpans.mock.calls.length,
  });

  it('reads the view from the path and names the view in the title', async () => {
    setPageUrl('/analyze?project=p1&range=24h&viz=table');
    render(TracesExplorer);
    expect(screen.getByRole('heading', { level: 1, name: 'Analyze' })).toBeInTheDocument();
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('group', { name: 'View' })).toBeInTheDocument();
  });

  it('shows no facet rail, charts, saved views, stats line or trace hints there', async () => {
    setPageUrl('/analyze?project=p1&range=24h&viz=table');
    render(TracesExplorer);
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalled());
    expect(screen.queryByLabelText('Trace filters')).toBeNull();
    expect(screen.queryByTestId('trace-charts-strip')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Saved views' })).toBeNull();
    expect(screen.queryByTestId('traces-stats')).toBeNull();
    expect(screen.queryByTestId('traces-hints')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Export' })).toBeNull();
  });

  it('opens Analyze from the tab and starts on page 1', async () => {
    setPageUrl('?project=p1&range=24h&page=3');
    render(TracesExplorer);
    await loaded();
    openView('analyze');
    const url = page.url;
    expect(url.pathname).toBe('/dashboard/traces/analyze');
    expect(url.searchParams.has('page')).toBe(false);
  });

  it('peek and span render the sheet with the span selected and fetch no analysis', async () => {
    setPageUrl('/analyze?project=p1&range=24h&viz=table&spans=1&peek=trace-a&span=a');
    render(TracesExplorer);
    expect(await screen.findByTestId('trace-peek-sheet')).toBeInTheDocument();
    await waitFor(() => expect(api.searchSpans).toHaveBeenCalledTimes(1));
    await settle();
    expect(spanCalls()).toEqual({ aggregate: 1, heatmap: 0, list: 1 });
    expect(api.getTrace).toHaveBeenCalledWith('trace-a', 'p1');
  });

  it('a span row click writes peek and span and refetches nothing', async () => {
    setPageUrl('/analyze?project=p1&range=24h&viz=table&spans=1');
    render(TracesExplorer);
    const rowEl = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-span-id="b"]');
      expect(el).not.toBeNull();
      return el!;
    });
    await fireEvent.click(rowEl);
    const url = lastGotoUrl();
    expect(url.searchParams.get('peek')).toBe('trace-b');
    expect(url.searchParams.get('span')).toBe('b');
    expect(url.pathname).toBe('/dashboard/traces/analyze');
    await screen.findByTestId('trace-peek-sheet');
    await settle();
    expect(spanCalls()).toEqual({ aggregate: 1, heatmap: 0, list: 1 });
  });

  it('J and K step through the spans of the list without a request, and Esc removes peek and span', async () => {
    setPageUrl('/analyze?project=p1&range=24h&viz=table&spans=1&peek=trace-a&span=a');
    render(TracesExplorer);
    await screen.findByTestId('trace-peek-sheet');
    await waitFor(() => expect(api.searchSpans).toHaveBeenCalled());
    await settle();
    action('traces:next');
    await waitFor(() => expect(lastGotoUrl().searchParams.get('span')).toBe('b'));
    expect(lastGotoUrl().searchParams.get('peek')).toBe('trace-b');
    await settle();
    expect(spanCalls()).toEqual({ aggregate: 1, heatmap: 0, list: 1 });
    await fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(lastGotoUrl().searchParams.has('peek')).toBe(false));
    expect(lastGotoUrl().searchParams.has('span')).toBe(false);
  });

  it('back on Traces keeps attr and the analyze keys, and removes nothing else', async () => {
    setPageUrl('/analyze?project=p1&range=24h&viz=table&gb=service&attr=http.route:%2Fx&service=api');
    render(TracesExplorer);
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalled());
    openView('traces');
    const url = page.url;
    expect(url.searchParams.has('tab')).toBe(false);
    expect(url.searchParams.get('attr')).toBe('http.route:/x');
    expect(url.searchParams.get('gb')).toBe('service');
    expect(url.searchParams.get('service')).toBe('api');
  });

  it('switching to Traces and back asks for nothing that did not change', async () => {
    setPageUrl('/analyze?project=p1&range=24h&viz=table');
    render(TracesExplorer);
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalledTimes(1));
    openView('traces');
    await loaded();
    openView('analyze');
    await screen.findByRole('group', { name: 'View' });
    await settle();
    // The list asks for the services of "Touches service" (limit 100); the analysis is not read again.
    expect(api.aggregateSpans.mock.calls.filter((c: any[]) => c[0].limit !== 100)).toHaveLength(1);
  });

  it('keeps the trace list shortcuts inactive, with / on its own filter', async () => {
    setPageUrl('/analyze?project=p1&range=24h&viz=table');
    render(TracesExplorer);
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalled());
    await settle();
    clearCalls();
    for (const id of ['traces:next', 'traces:errors', 'traces:facets', 'traces:open', 'traces:peek']) {
      action(id);
    }
    await settle();
    action('traces:focus');
    expect(document.activeElement?.id).toBe('trace-query-input');
    expect(goto).not.toHaveBeenCalled();
    expect(api.getTraces).not.toHaveBeenCalled();
    expect(api.aggregateSpans).not.toHaveBeenCalled();
  });

  it('a saved view neither stores nor reports the analyze keys', async () => {
    setPageUrl('/analyze?project=p1&range=24h&viz=table&gb=service&measure=p95&kind=SERVER&spans=1&span=a');
    render(TracesExplorer);
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Saved views' })).toBeNull();
  });
});

describe('TracesExplorer compare selection', () => {
  const box = (id: string) => row(id)!.querySelector<HTMLElement>('[data-select-box]')!;
  const checked = (id: string) => box(id).getAttribute('aria-checked') === 'true';
  const compareButton = () => screen.getByRole('button', { name: 'Compare' });

  it('a checkbox click selects the row and does not open the peek', async () => {
    render(TracesExplorer);
    await loaded();
    vi.mocked(goto).mockClear();
    await fireEvent.click(box('t2'));
    expect(checked('t2')).toBe(true);
    expect(screen.getByTestId('compare-bar')).toHaveTextContent('1 selected');
    expect(goto).not.toHaveBeenCalled();
    expect(screen.queryByTestId('trace-peek-sheet')).toBeNull();
  });

  it('shows the bar in a fixed polite region, so the list never moves when the first row is picked', async () => {
    render(TracesExplorer);
    await loaded();
    const region = document.querySelector('[role="status"][aria-live="polite"].fixed')!;
    expect(region).not.toBeNull();
    expect(region.querySelector('[data-testid="compare-bar"]')).toBeNull();
    await fireEvent.click(box('t2'));
    const bar = screen.getByTestId('compare-bar');
    expect(region.contains(bar)).toBe(true);
    const table = screen.getByRole('table', { name: 'Traces' });
    expect(table.parentElement!.previousElementSibling?.contains(bar) ?? false).toBe(false);
    expect(bar.nextElementSibling).toBeNull();
  });

  it('a plain row click still opens the peek', async () => {
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(row('t2')!.querySelector('a[data-trace-link]')!);
    expect(lastGotoUrl().searchParams.get('peek')).toBe('t2');
  });

  it('enables Compare for exactly two rows and goes to the compare page in selection order', async () => {
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(box('t3'));
    expect(compareButton()).toBeDisabled();
    await fireEvent.click(box('t1'));
    expect(screen.getByTestId('compare-bar')).toHaveTextContent('2 selected');
    expect(compareButton()).toBeEnabled();
    await fireEvent.click(compareButton());
    await waitFor(() => expect(lastGotoUrl().pathname).toBe('/dashboard/traces/compare'));
    const url = lastGotoUrl();
    expect(url.searchParams.get('a')).toBe('t3');
    expect(url.searchParams.get('b')).toBe('t1');
    expect(url.searchParams.get('project')).toBe('p1');
  });

  it('disables Compare for three rows and says why', async () => {
    render(TracesExplorer);
    await loaded();
    for (const id of ['t1', 't2', 't3']) await fireEvent.click(box(id));
    expect(compareButton()).toBeDisabled();
    expect(compareButton()).toHaveAttribute('title', 'Select exactly two traces');
  });

  it('x toggles the focused row', async () => {
    render(TracesExplorer);
    await loaded();
    action('traces:next');
    await waitFor(() => expect(row('t1')).toHaveAttribute('data-focused'));
    action('traces:select');
    await waitFor(() => expect(checked('t1')).toBe(true));
    action('traces:select');
    await waitFor(() => expect(checked('t1')).toBe(false));
  });

  it('does not register x while a peek is open', async () => {
    setPageUrl('?project=p1&range=24h&peek=t1');
    render(TracesExplorer);
    await screen.findByTestId('trace-peek-sheet');
    expect(registeredIds()).not.toContain('traces:select');
  });

  it('keeps the selection across a sort', async () => {
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(box('t2'));
    await fireEvent.click(within(screen.getByRole('table', { name: 'Traces' })).getByRole('button', { name: 'Duration' }));
    await waitFor(() => expect(lastGotoUrl().searchParams.get('sortBy')).toBe('duration'));
    expect(checked('t2')).toBe(true);
  });

  it('clears the selection when a filter changes', async () => {
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(box('t2'));
    action('traces:errors');
    await waitFor(() => expect(screen.queryByTestId('compare-bar')).toBeNull());
  });

  it('clears the selection when the page size changes', async () => {
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(box('t2'));
    await chooseSelectOption(screen.getByRole('combobox', { name: 'Rows per page' }), '100');
    await waitFor(() => expect(screen.queryByTestId('compare-bar')).toBeNull());
  });

  it('clears the selection when the project changes', async () => {
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(box('t2'));
    scopeStore.setProjects(['p2']);
    await waitFor(() => expect(screen.queryByTestId('compare-bar')).toBeNull());
  });

  it('has no selection column on a phone', async () => {
    phone(true);
    render(TracesExplorer);
    await waitFor(() => expect(document.querySelector('[data-trace-link]')).not.toBeNull());
    expect(document.querySelector('[data-select-box]')).toBeNull();
  });
});

describe('TracesExplorer analyze: final fix wave', () => {
  const heatmapChart = () => charts.find((c) => c.el.getAttribute('data-testid') === 'span-heatmap');
  const traceCalls = () => ({
    list: api.getTraces.mock.calls.length,
    stats: api.getStats.mock.calls.length,
    ops: api.getOperations.mock.calls.length,
  });

  it('I3: loads no trace list, stats or operations while on Analyze', async () => {
    setPageUrl('/analyze?project=p1&range=24h&viz=table');
    render(TracesExplorer);
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalledTimes(1));
    await settle();
    expect(traceCalls()).toEqual({ list: 0, stats: 0, ops: 0 });
  });

  it('I3: filter, sort and page changes on Analyze do not reload them, and coming back loads only what is stale', async () => {
    setPageUrl('?project=p1&range=24h');
    render(TracesExplorer);
    await loaded();
    await settle();
    openView('analyze');
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalled());
    clearCalls();
    const input = screen.getByLabelText('Attribute filter');
    await fireEvent.input(input, { target: { value: 'http.route:/x' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(lastGotoUrl().searchParams.get('attr')).toBe('http.route:/x'));
    await settle();
    expect(traceCalls()).toEqual({ list: 0, stats: 0, ops: 0 });
    openView('traces');
    await waitFor(() => expect(api.getTraces).toHaveBeenCalledTimes(1));
    expect(api.getTraces).toHaveBeenCalledWith(expect.objectContaining({ attr: 'http.route:/x' }));
    await settle();
    expect(api.getStats).not.toHaveBeenCalled();
    expect(api.getOperations).not.toHaveBeenCalled();
  });

  describe('I4: one navigation for a drag', () => {
    const cells = [{ time: new Date(Date.now() - 3600_000).toISOString(), bucket: 3, count: 10, errorCount: 1 }];
    beforeEach(() => {
      api.getSpanHeatmap.mockResolvedValue({ bounds, cells, bucketSeconds: 300 });
    });

    it('carries range, durations, page 1 and spans open together, and asks for the heatmap once more', async () => {
      setPageUrl('/analyze?project=p1&range=24h&viz=heatmap&spans=1&page=3');
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const impl = vi.mocked(goto).getMockImplementation()!;
      vi.mocked(goto).mockImplementation(async (url: any, opts: any) => {
        await gate;
        return impl(url, opts);
      });
      render(TracesExplorer);
      await waitFor(() => expect(api.getSpanHeatmap).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(heatmapChart()?.handlers.brushSelected).toBeTypeOf('function'));
      heatmapChart()!.handlers.brushSelected({ batch: [{ areas: [{ coordRange: [[1, 2], [3, 5]] }] }] });
      await waitFor(() => expect(vi.mocked(goto)).toHaveBeenCalledTimes(1));
      await settle();
      // While the navigation is pending nothing else navigates and nothing is requested.
      expect(vi.mocked(goto)).toHaveBeenCalledTimes(1);
      expect(api.getSpanHeatmap).toHaveBeenCalledTimes(1);
      const url = new URL(String(vi.mocked(goto).mock.calls[0][0]), 'http://localhost');
      expect(url.searchParams.has('from') && url.searchParams.has('to')).toBe(true);
      expect(url.searchParams.has('range')).toBe(false);
      expect(url.searchParams.get('minDuration')).not.toBeNull();
      expect(url.searchParams.get('spans')).toBe('1');
      expect(url.searchParams.has('page')).toBe(false);
      release();
      await waitFor(() => expect(api.getSpanHeatmap).toHaveBeenCalledTimes(2));
      await settle();
      expect(api.getSpanHeatmap).toHaveBeenCalledTimes(2);
      expect(api.getSpanHeatmap.mock.calls[1][0].minDurationMs).toBeDefined();
      vi.mocked(goto).mockImplementation(impl);
    });

    it('"Use the last N days" navigates once with the narrowed range and leaves nothing pending', async () => {
      setPageUrl('/analyze?project=p1&range=30d&viz=table&gb=attr:http.route');
      render(TracesExplorer);
      await fireEvent.click(await screen.findByRole('button', { name: /last 7 days/i }));
      await waitFor(() => expect(vi.mocked(goto)).toHaveBeenCalledTimes(1));
      const url = lastGotoUrl();
      expect(url.searchParams.get('range')).toBe('7d');
      await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalledTimes(1));
      // A later filter change does not bring a stale range back.
      scopeStore.setRange({ kind: 'preset', preset: '1h' });
      setPageUrl('/analyze?project=p1&range=1h&viz=table&gb=attr:http.route');
      vi.mocked(goto).mockClear();
      const input = screen.getByLabelText('Attribute filter');
      await fireEvent.input(input, { target: { value: 'a:b' } });
      await fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(vi.mocked(goto)).toHaveBeenCalled());
      expect(lastGotoUrl().searchParams.get('range')).toBe('1h');
      expect(lastGotoUrl().searchParams.has('from')).toBe(false);
    });
  });

  it('I10: Refresh recomputes a relative range and reload the analysis', async () => {
    setPageUrl('/analyze?project=p1&range=1h&viz=table');
    render(TracesExplorer);
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalledTimes(1));
    const first = api.aggregateSpans.mock.calls[0][0];
    await new Promise((r) => setTimeout(r, 15));
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalledTimes(2));
    expect(Date.parse(api.aggregateSpans.mock.calls[1][0].to)).toBeGreaterThan(Date.parse(first.to));
    expect(traceCalls()).toEqual({ list: 0, stats: 0, ops: 0 });
  });

  it('I5: a status group opens exactly that status, and leaving Analyze drops it', async () => {
    api.aggregateSpans.mockResolvedValue({
      groups: [{ values: ['UNSET'], count: 9, errorCount: 0, errorRate: 0, avgMs: 1, p50Ms: 1, p95Ms: 1, p99Ms: 1, sumMs: 9 }],
      totalGroups: 1,
      percentiles: 'exact',
      bucketSeconds: 3600,
    });
    setPageUrl('/analyze?project=p1&range=24h&viz=table&gb=status');
    render(TracesExplorer);
    await screen.findByRole('button', { name: 'Actions for UNSET' });
    await chooseRowAction('UNSET', 'View spans');
    await waitFor(() => expect(lastGotoUrl().searchParams.getAll('spanStatus')).toEqual(['UNSET']));
    await waitFor(() => expect(api.searchSpans).toHaveBeenCalled());
    expect(api.searchSpans.mock.calls.at(-1)![0].status).toEqual(['UNSET']);
    expect(screen.getByText('Span status: UNSET')).toBeInTheDocument();
    openView('traces');
    expect(page.url.searchParams.has('spanStatus')).toBe(false);
  });
});

describe('TracesExplorer create alert (EP05)', () => {
  beforeEach(() => {
    toasts.withAction.mockClear();
  });
  const dialog = () => screen.queryByTestId('span-dialog');

  it('opens the dialog with the Analyze view as the seed and toasts a link after saving', async () => {
    setPageUrl('/analyze?project=p1&range=24h&viz=table&gb=service&measure=p95&service=api&kind=SERVER');
    render(TracesExplorer);
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalled());
    await screen.findByText('api');
    expect(dialog()).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Create alert' }));
    const d = await screen.findByTestId('span-dialog');
    expect(d.getAttribute('data-project')).toBe('p1');
    expect(JSON.parse(d.getAttribute('data-seed')!)).toEqual({
      measure: 'p95Ms',
      filters: { service: ['api'], kind: ['SERVER'] },
      groupBy: ['service'],
    });
    expect(JSON.parse(d.getAttribute('data-current')!)).toBe(9);
    expect(JSON.parse(d.getAttribute('data-notes')!).length).toBeGreaterThan(0);

    await fireEvent.click(within(d).getByRole('button', { name: 'stub save' }));
    expect(toasts.withAction).toHaveBeenCalledTimes(1);
    const [message, action] = toasts.withAction.mock.calls[0];
    expect(message).toBe('Span alert created');
    expect(action.label).toBe('View alert');
    vi.mocked(goto).mockClear();
    action.onClick();
    expect(vi.mocked(goto).mock.calls[0][0]).toBe('/dashboard/alerts?rule=new1');
  });

  it('seeds from an operation row', async () => {
    setPageUrl('/operations?project=p1&range=24h');
    render(TracesExplorer);
    await screen.findByRole('button', { name: 'Actions for slow' });
    await chooseRowAction('slow', 'Create alert');
    const d = await screen.findByTestId('span-dialog');
    expect(JSON.parse(d.getAttribute('data-seed')!)).toEqual({
      measure: 'p95Ms',
      filters: { service: ['api'], operation: 'slow', kind: ['SERVER', 'CONSUMER'] },
      groupBy: [],
    });
  });

  it('offers no alert while several projects are in scope (an alert watches one)', async () => {
    api.getServices.mockResolvedValue([]);
    scopeStore.set({ projectIds: [], range: { kind: 'preset', preset: '24h' } });
    setPageUrl('/analyze?range=24h&viz=table');
    render(TracesExplorer);
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalled());
    expect(await screen.findByRole('button', { name: 'Create alert' })).toBeDisabled();
  });

  it('offers it for the only project of the organization when none is picked', async () => {
    const all = orgProjects.list;
    orgProjects.list = all.slice(0, 1);
    try {
      scopeStore.set({ projectIds: [], range: { kind: 'preset', preset: '24h' } });
      setPageUrl('/analyze?range=24h&viz=table&gb=service');
      render(TracesExplorer);
      await screen.findByText('api');
      await fireEvent.click(screen.getByRole('button', { name: 'Create alert' }));
      expect((await screen.findByTestId('span-dialog')).getAttribute('data-project')).toBe('p1');
    } finally {
      orgProjects.list = all;
    }
  });
});

describe('TracesExplorer over several projects', () => {
  const both = ['p1', 'p2'];
  const inProject = (id: string, project: string) => ({ ...trace(id), project_id: project });
  const allProjects = (search = '') => {
    scopeStore.set({ projectIds: [], range: { kind: 'preset', preset: '24h' } });
    setPageUrl(`?range=24h${search}`);
  };

  it('an empty selection reads every project of the organization on the list, facets, volume, histogram and stats', async () => {
    allProjects();
    render(TracesExplorer);
    await loaded();
    expect(api.getTraces).toHaveBeenCalledWith(expect.objectContaining({ projectId: both }));
    await waitFor(() => expect(api.getTraceFacets).toHaveBeenCalledWith(expect.objectContaining({ projectId: both })));
    expect(api.getTraceVolume).toHaveBeenCalledWith(expect.objectContaining({ projectId: both }));
    expect(api.getLatencyHistogram).toHaveBeenCalledWith(expect.objectContaining({ projectId: both }));
    expect(api.getStats).toHaveBeenCalledWith(both, expect.any(String), expect.any(String), expect.anything());
  });

  it('a selection of two projects reads those two', async () => {
    scopeStore.set({ projectIds: ['p2'], range: { kind: 'preset', preset: '24h' } });
    setPageUrl('?project=p1,p2&range=24h');
    render(TracesExplorer);
    await loaded();
    expect(api.getTraces).toHaveBeenCalledWith(expect.objectContaining({ projectId: both }));
  });

  it('loads the service colours of every project in scope', async () => {
    allProjects();
    render(TracesExplorer);
    await waitFor(() => expect(api.getServices).toHaveBeenCalledWith('p1'));
    expect(api.getServices).toHaveBeenCalledWith('p2');
  });

  it('Operations, Service map and Analyze ask with the list', async () => {
    allProjects('&tab=operations');
    const ops = render(TracesExplorer);
    await waitFor(() => expect(api.getOperations).toHaveBeenCalledWith(expect.objectContaining({ projectId: both })));
    ops.unmount();
    allProjects('&tab=map');
    const map = render(TracesExplorer);
    await waitFor(() => expect(api.getServiceMap).toHaveBeenCalledWith(both, expect.any(String), expect.any(String)));
    map.unmount();
    allProjects('&tab=analyze&viz=table');
    render(TracesExplorer);
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalledWith(expect.objectContaining({ projectId: both })));
  });

  it('each row opens under its own project', async () => {
    api.getTraces.mockResolvedValue({ traces: [inProject('t1', 'p1'), inProject('t2', 'p2')], total: 2 });
    allProjects();
    render(TracesExplorer);
    await loaded('t2');
    const href = (id: string) => row(id)!.querySelector('a[data-trace-link]')!.getAttribute('href');
    expect(href('t1')).toBe('/dashboard/traces/t1?project=p1');
    expect(href('t2')).toBe('/dashboard/traces/t2?project=p2');
    // The O shortcut opens the focused row under its project too.
    await fireEvent.click(row('t2')!.querySelector('a[data-trace-link]')!);
    vi.mocked(goto).mockClear();
    action('traces:open');
    await waitFor(() => expect(lastGotoUrl().pathname).toBe('/dashboard/traces/t2'));
    expect(lastGotoUrl().searchParams.get('project')).toBe('p2');
  });

  it('the peek of a trace loads it under the trace project', async () => {
    api.getTraces.mockResolvedValue({ traces: [inProject('t1', 'p1'), inProject('t2', 'p2')], total: 2 });
    allProjects();
    render(TracesExplorer);
    await loaded('t2');
    api.getTrace.mockClear();
    await fireEvent.click(row('t2')!.querySelector('a[data-trace-link]')!);
    await waitFor(() => expect(api.getTrace).toHaveBeenCalledWith('t2', 'p2'));
  });

  it('compares two traces of one project and refuses two of different projects', async () => {
    api.getTraces.mockResolvedValue({
      traces: [inProject('t1', 'p1'), inProject('t2', 'p2'), inProject('t3', 'p2')],
      total: 3,
    });
    allProjects();
    render(TracesExplorer);
    await loaded('t3');
    const box = (id: string) => row(id)!.querySelector<HTMLElement>('[data-select-box]')!;
    const compare = () => screen.getByRole('button', { name: 'Compare' });
    await fireEvent.click(box('t1'));
    await fireEvent.click(box('t2'));
    expect(compare()).toBeDisabled();
    expect(compare()).toHaveAttribute('title', 'Select two traces of the same project');
    await fireEvent.click(box('t1'));
    await fireEvent.click(box('t3'));
    expect(compare()).toBeEnabled();
    await fireEvent.click(compare());
    await waitFor(() => expect(lastGotoUrl().pathname).toBe('/dashboard/traces/compare'));
    expect(lastGotoUrl().searchParams.get('project')).toBe('p2');
  });

  it('the live tail streams the list of projects', async () => {
    const es = { close: vi.fn(), onmessage: null, onerror: null };
    api.createTracesEventSource.mockResolvedValue(es);
    allProjects();
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(screen.getByRole('switch', { name: /Live tail/ }));
    await waitFor(() => expect(api.createTracesEventSource).toHaveBeenCalledWith(expect.objectContaining({ projectId: both })));
  });

  it('a changed scope with the same projects in another order loads nothing again', async () => {
    scopeStore.set({ projectIds: ['p1', 'p2'], range: { kind: 'preset', preset: '24h' } });
    setPageUrl('?project=p1,p2&range=24h');
    render(TracesExplorer);
    await loaded();
    await settle();
    const before = api.getTraces.mock.calls.length;
    scopeStore.set({ projectIds: ['p2', 'p1'], range: { kind: 'preset', preset: '24h' } });
    await settle();
    expect(api.getTraces.mock.calls.length).toBe(before);
  });

  it('the export dialog names the projects it covers', async () => {
    allProjects();
    render(TracesExplorer);
    await loaded();
    await fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Export' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('One');
    expect(dialog).toHaveTextContent('Two');
  });
});

/** An auto-refresh tick: a tab that comes back into view refreshes at once. */
const autoTick = () => document.dispatchEvent(new Event('visibilitychange'));

describe('TracesExplorer auto-refresh ticks', () => {
  beforeEach(() => localStorage.setItem('logtide:auto-refresh:traces', '900000'));
  const never = () => new Promise(() => {});
  const boom = () => Promise.reject(new Error('boom'));
  const busy = () => document.querySelectorAll('[aria-busy="true"], .opacity-60').length;

  it('list: no loading state, and failures keep every area', async () => {
    render(TracesExplorer);
    await loaded();
    await waitFor(() => expect(screen.getByTestId('traces-stats')).toHaveTextContent('p95 476ms'));
    await settle();
    clearCalls();
    const before = document.body.textContent;
    const calm = busy();
    const all = ['getTraces', 'getTraceFacets', 'getTraceVolume', 'getStats', 'getLatencyHistogram'];
    const fail: Array<() => void> = [];
    for (const k of all) api[k].mockImplementationOnce(() => new Promise((_, reject) => fail.push(() => reject(new Error('boom')))));
    autoTick();
    await settle();
    expect(fail).toHaveLength(all.length);
    expect(busy()).toBe(calm);
    expect(document.body.textContent).toBe(before);
    fail.forEach((f) => f());
    await settle();
    expect(document.body.textContent).toBe(before);
  });

  it('list: a tick that works replaces the rows and clears earlier errors', async () => {
    for (const k of ['getTraces', 'getTraceFacets', 'getTraceVolume', 'getStats', 'getLatencyHistogram']) api[k].mockImplementationOnce(boom);
    render(TracesExplorer);
    await waitFor(() => expect(screen.getAllByText(/boom/).length).toBeGreaterThan(3));
    autoTick();
    await loaded();
    await waitFor(() => expect(screen.queryByText(/boom/)).toBeNull());
  });

  it('list: the answer of a tick is dropped when the filters changed meanwhile', async () => {
    render(TracesExplorer);
    await loaded();
    await settle();
    const slow = deferred<unknown>();
    api.getTraces.mockReturnValueOnce(slow.promise);
    autoTick();
    api.getTraces.mockResolvedValue({ traces: [trace('filtered')], total: 1 });
    setPageUrl('?project=p1&range=24h&status=errors');
    await loaded('filtered');
    slow.resolve({ traces: [trace('late')], total: 1 });
    await settle();
    expect(row('late')).toBeNull();
    expect(row('filtered')).not.toBeNull();
  });

  it('operations: quiet, and a failure keeps the rows', async () => {
    setPageUrl('/operations?project=p1&range=24h');
    render(TracesExplorer);
    await screen.findByRole('button', { name: 'slow' });
    await settle();
    const calm = busy();
    let fail!: (e: Error) => void;
    api.getOperations.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    api.getStats.mockImplementationOnce(boom);
    autoTick();
    await settle();
    expect(busy()).toBe(calm);
    fail(new Error('boom'));
    await settle();
    expect(screen.getByRole('button', { name: 'slow' })).toBeInTheDocument();
    expect(screen.queryByText(/boom/)).toBeNull();
  });

  it('map: quiet, and a failure keeps the map', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setPageUrl('/service-map?project=p1&range=24h');
    render(TracesExplorer);
    await waitFor(() => expect(api.getServiceMap).toHaveBeenCalledTimes(1));
    await settle();
    const before = document.body.textContent;
    let fail!: (e: Error) => void;
    api.getServiceMap.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    autoTick();
    await waitFor(() => expect(api.getServiceMap).toHaveBeenCalledTimes(2));
    await settle();
    expect(document.body.textContent).toBe(before);
    expect(document.querySelector('.animate-spin')).toBeNull();
    fail(new Error('boom'));
    await settle();
    expect(screen.queryByText(/Failed to load service map/)).toBeNull();
    expect(document.body.textContent).toBe(before);
  });

  it('analyze: quiet, and a failure keeps the groups and the spans', async () => {
    setPageUrl('/analyze?project=p1&range=24h&viz=table&spans=1');
    render(TracesExplorer);
    await screen.findByText('GET /a');
    await settle();
    const calm = busy();
    api.aggregateSpans.mockImplementationOnce(boom);
    api.searchSpans.mockImplementationOnce(never);
    autoTick();
    await waitFor(() => expect(api.searchSpans).toHaveBeenCalledTimes(2));
    await settle();
    expect(api.aggregateSpans).toHaveBeenCalledTimes(2);
    expect(busy()).toBe(calm);
    expect(screen.queryByText(/boom/)).toBeNull();
    expect(within(screen.getByRole('region', { name: 'Groups' })).getByText('1 group')).toBeInTheDocument();
  });

  describe('peek with several projects in scope', () => {
    const inP2 = (id: string) => ({ ...trace(id), project_id: 'p2' });
    const several = (path: string, search: string) => {
      scopeStore.set({ projectIds: [], range: { kind: 'preset', preset: '24h' } });
      setPageUrl(`${path}?range=24h${search}`);
    };
    const ID = 'ab'.repeat(16);

    it('keeps the project when the row leaves the page', async () => {
      api.getTraces.mockResolvedValue({ traces: [inP2('t1')], total: 1 });
      several('', '&peek=t1');
      render(TracesExplorer);
      await waitFor(() => expect(api.getTrace).toHaveBeenCalledWith('t1', 'p2'));
      await settle();
      api.getTrace.mockClear();
      api.getTraces.mockResolvedValue({ traces: [inP2('t9')], total: 1 });
      autoTick();
      await loaded('t9');
      await settle();
      expect(api.getTrace).not.toHaveBeenCalled();
      expect(screen.getByTestId('trace-view-embedded').querySelector('[data-testid="trace-area"]')).not.toBeNull();
      await fireEvent.click(screen.getByRole('button', { name: 'Open full page' }));
      await waitFor(() => expect(lastGotoUrl().pathname).toBe('/dashboard/traces/t1'));
      expect(lastGotoUrl().searchParams.get('project')).toBe('p2');
    });

    it('analyze: keeps the project when the span leaves the list', async () => {
      api.searchSpans.mockResolvedValue({ spans: [{ ...analyzeSpan('a'), project_id: 'p2' }], total: 1 });
      several('/analyze', '&viz=table&spans=1&peek=trace-a&span=a');
      render(TracesExplorer);
      await waitFor(() => expect(api.getTrace).toHaveBeenCalledWith('trace-a', 'p2'));
      await settle();
      api.getTrace.mockClear();
      api.searchSpans.mockResolvedValue({ spans: [{ ...analyzeSpan('z'), project_id: 'p1' }], total: 1 });
      autoTick();
      await screen.findByText('GET /z');
      await settle();
      expect(api.getTrace).not.toHaveBeenCalled();
      expect(screen.getByTestId('trace-area')).toBeInTheDocument();
    });

    it('a link to a trace that is not on the page looks its project up', async () => {
      api.getTrace.mockImplementation(async (id: string, project: string) => {
        if (project !== 'p2') throw Object.assign(new Error('Not Found'), { status: 404 });
        return trace(id);
      });
      several('', `&peek=${ID}`);
      render(TracesExplorer);
      expect(await screen.findByTestId('trace-area')).toBeInTheDocument();
      expect(api.getTraceSpans).toHaveBeenCalledWith(ID, 'p2');
    });

    it('a link to a trace no project has says so', async () => {
      api.getTrace.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
      several('', `&peek=${ID}`);
      render(TracesExplorer);
      expect(await screen.findByText('This trace is no longer available')).toBeInTheDocument();
    });
  });
});

describe('TracesExplorer when the projects cannot be loaded', () => {
  afterEach(() => {
    orgProjects.fail = false;
  });

  it('shows the error with a retry instead of an empty list', async () => {
    orgProjects.fail = true;
    render(TracesExplorer);
    expect(await screen.findByText('Could not load projects')).toBeInTheDocument();
    expect(screen.queryByLabelText('Trace filters')).toBeNull();
    orgProjects.fail = false;
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText('Could not load projects')).toBeNull());
    await waitFor(() => expect(api.getTraces).toHaveBeenCalled());
  });
});
