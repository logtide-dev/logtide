import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('echarts', () => ({
  init: () => ({ setOption: vi.fn(), dispatchAction: vi.fn(), resize: vi.fn(), dispose: vi.fn(), on: vi.fn(), off: vi.fn() }),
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
vi.mock('$lib/api/projects', () => ({
  ProjectsAPI: class {
    async getProjects() {
      return { projects: [{ id: 'p1', name: 'One' }] };
    }
    async getProjectDataAvailability() {
      return { logs: [], traces: ['p1'], metrics: [] };
    }
  },
}));
vi.mock('$lib/api/saved-searches', () => ({
  savedSearchesAPI: { listViews: vi.fn(async () => []), createView: vi.fn(), updateView: vi.fn() },
}));
vi.mock('$lib/api/traces', () => ({
  tracesAPI: {
    getTraces: vi.fn(),
    getTraceFacets: vi.fn(),
    getTraceVolume: vi.fn(),
    getStats: vi.fn(),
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

import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';
import { goto } from '$app/navigation';
import { tracesAPI } from '$lib/api/traces';
import { scopeStore } from '$lib/stores/scope';
import { setPageUrl } from './test-page-state.svelte';
import TracesExplorer from './TracesExplorer.svelte';
import TraceTable from './TraceTable.svelte';
import OperationsTab from './OperationsTab.svelte';
import TraceView from './TraceView.svelte';
import { chooseSelectOption } from '$lib/test-utils/select-field';

const api = vi.mocked(tracesAPI, true) as any;
const realMatchMedia = window.matchMedia;

function phone(on: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: on && query.includes('max-width'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

function trace(id: string, over: Record<string, unknown> = {}) {
  return {
    trace_id: id,
    service_name: 'api',
    root_service_name: 'api',
    root_operation_name: `GET /${id}`,
    start_time: '2026-10-22T10:00:00.000Z',
    end_time: '2026-10-22T10:00:01.000Z',
    duration_ms: 1234,
    span_count: 3,
    error: false,
    ...over,
  };
}

const stats = {
  total_traces: 10,
  total_spans: 99,
  avg_duration_ms: 5,
  max_duration_ms: 90,
  p95_duration_ms: 80,
  error_count: 1,
  error_rate: 0.1,
};
const op = {
  service: 'api',
  operation: 'slow',
  count: 10,
  errorCount: 0,
  errorRate: 0,
  avgMs: 1,
  p50Ms: 1,
  p95Ms: 900,
  p99Ms: 950,
  throughputPerMin: 1,
};

beforeEach(() => {
  phone(true);
  scopeStore.reset();
  for (const fn of Object.values(api) as any[]) fn.mockReset();
  api.getTraces.mockResolvedValue({ traces: [trace('t1')], total: 1 });
  api.getTraceFacets.mockResolvedValue({ status: { error: 1, ok: 9 }, services: [{ value: 'api', count: 10 }], operations: [] });
  api.getTraceVolume.mockResolvedValue([{ time: '2026-10-22T09:00:00.000Z', total: 3, errors: 0 }]);
  api.getStats.mockResolvedValue(stats);
  api.getOperations.mockResolvedValue([op]);
  api.getLatencyHistogram.mockResolvedValue({ bounds: [1, 2], counts: [1, 1, 0] });
  api.getServices.mockResolvedValue(['api', 'web']);
  api.getErrorGroupsByTrace.mockResolvedValue([]);
  setPageUrl('?project=p1&range=24h');
});

afterEach(() => {
  window.matchMedia = realMatchMedia;
});

function listProps(over: Record<string, unknown> = {}) {
  return {
    traces: [trace('t1'), trace('t2', { error: true })],
    projectId: 'p1',
    serviceOrder: ['api'],
    loading: false,
    total: 2,
    page: 1,
    pageSize: 50,
    sortBy: 'start_time',
    sortOrder: 'desc',
    focusedId: null,
    peekId: null,
    filtersActive: false,
    onSort: vi.fn(),
    onPageChange: vi.fn(),
    onPageSizeChange: vi.fn(),
    onFocus: vi.fn(),
    onPeek: vi.fn(),
    onOpen: vi.fn(),
    onCopyId: vi.fn(),
    onClearFilters: vi.fn(),
    ...over,
  } as any;
}

describe('traces list on a phone', () => {
  it('stacks each trace as a link row instead of a table', () => {
    const onOpen = vi.fn();
    const { container } = render(TraceTable, { props: listProps({ onOpen }) });
    expect(container.querySelector('[role="table"]')).toBeNull();
    const rows = container.querySelectorAll('[data-trace-link]');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute('href', expect.stringContaining('t1'));
    expect(rows[0]).toHaveTextContent('GET /t1');
    expect(rows[0]).toHaveTextContent('1.23s');
    expect(rows[0]).toHaveTextContent('3 spans');
    fireEvent.click(rows[0]);
    expect(onOpen).toHaveBeenCalledWith('t1');
  });

  it('sorts through a labelled select', async () => {
    const onSort = vi.fn();
    render(TraceTable, { props: listProps({ onSort }) });
    const select = screen.getByLabelText('Sort by');
    await chooseSelectOption(select, 'Slowest first');
    expect(onSort).toHaveBeenCalledWith('duration', 'desc');
  });

  it('keeps the table on desktop', () => {
    phone(false);
    const { container } = render(TraceTable, { props: listProps() });
    expect(container.querySelector('[role="table"]')).not.toBeNull();
    expect(screen.queryByLabelText('Sort by')).toBeNull();
  });
});

describe('operations on a phone', () => {
  it('shows stacked rows with labelled values and opens on tap', async () => {
    const onOpen = vi.fn();
    const { container } = render(OperationsTab, {
      props: { rows: [op], loading: false, serviceOrder: ['api'], onOpen },
    });
    expect(container.querySelector('table')).toBeNull();
    const row = screen.getByTestId('data-table-list').querySelector('li') as HTMLElement;
    expect(row).toHaveTextContent('slow');
    expect(row).toHaveTextContent('Error rate');
    expect(row).toHaveTextContent('p95');
    await fireEvent.click(row);
    expect(onOpen).toHaveBeenCalledWith(op);
  });
});

describe('TracesExplorer on a phone', () => {
  it('fetches the latency histogram and the volume too', async () => {
    render(TracesExplorer);
    await waitFor(() => expect(api.getLatencyHistogram).toHaveBeenCalled());
    await waitFor(() => expect(api.getTraceVolume).toHaveBeenCalled());
  });

  it('labels the tabs and the stats, and keeps the rail behind a Filters button', async () => {
    render(TracesExplorer);
    await waitFor(() => expect(screen.getByTestId('traces-stats')).toBeInTheDocument());
    expect(screen.getByRole('tab', { name: /^Traces/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Operations/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Map' })).toBeInTheDocument();
    expect(screen.getByTestId('traces-toolbar')).toHaveTextContent('Export');
    expect(screen.getByTestId('traces-toolbar')).toHaveTextContent('Live tail');
    expect(screen.getByTestId('scope-zone')).toHaveClass('hidden');
    expect(screen.getByTestId('traces-stats')).toHaveTextContent('errors');
    expect(screen.queryByLabelText('Trace filters')).toBeNull();
    await fireEvent.click(await screen.findByRole('button', { name: /Filters/ }));
    expect(await screen.findByLabelText('Trace filters')).toBeInTheDocument();
  });

  it('fetches the histogram on desktop as well', async () => {
    phone(false);
    render(TracesExplorer);
    await waitFor(() => expect(api.getLatencyHistogram).toHaveBeenCalled());
  });
});

describe('TraceView on a phone', () => {
  function span(id: string, op: string) {
    return {
      span_id: id,
      trace_id: 't1',
      parent_span_id: null,
      service_name: 'api',
      operation_name: op,
      start_time: '2026-10-22T10:00:00.000Z',
      end_time: '2026-10-22T10:00:01.000Z',
      duration_ms: 1000,
      kind: 'SERVER',
      status_code: 'OK',
      status_message: null,
      attributes: {},
      events: null,
      links: null,
      resource_attributes: null,
      scope_name: null,
      scope_version: null,
    };
  }

  it('opens the span details as a full screen sheet', async () => {
    api.getTrace.mockResolvedValue(trace('t1'));
    api.getTraceSpans.mockResolvedValue({ spans: [span('s1', 'checkout')], total: 1 });
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    expect(await screen.findByTestId('waterfall-scroll')).toBeInTheDocument();
    expect(screen.getByTestId('trace-header')).toBeInTheDocument();
    await fireEvent.click(await screen.findByRole('button', { name: /api: checkout/ }));
    expect(await screen.findByTestId('span-sheet')).toBeInTheDocument();
    expect(screen.getByTestId('span-sheet').querySelector('aside')).not.toBeNull();
  });

  it('keeps the inline panel on desktop', async () => {
    phone(false);
    api.getTrace.mockResolvedValue(trace('t1'));
    api.getTraceSpans.mockResolvedValue({ spans: [span('s1', 'checkout')], total: 1 });
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await fireEvent.click(await screen.findByRole('button', { name: /api: checkout/ }));
    expect(await screen.findByLabelText('Span details')).toBeInTheDocument();
    expect(screen.queryByTestId('span-sheet')).toBeNull();
  });
});


function aSpan(id: string) {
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

describe('the Analyze tab on a phone', () => {
  it('a span row tap navigates to the full page with the span and renders no sheet', async () => {
    api.aggregateSpans.mockResolvedValue({ groups: [], totalGroups: 0, percentiles: 'exact', bucketSeconds: 3600 });
    api.searchSpans.mockResolvedValue({ spans: [aSpan('a')], total: 1 });
    setPageUrl('?project=p1&range=24h&tab=analyze&viz=table&spans=1&peek=trace-a');
    const stop = (e: Event) => e.preventDefault();
    document.addEventListener('click', stop);
    try {
      render(TracesExplorer);
      await waitFor(() => expect(document.querySelector('[data-testid="span-list"] a')).not.toBeNull());
      expect(screen.queryByTestId('trace-peek-sheet')).toBeNull();
      vi.mocked(goto).mockClear();
      const link = document.querySelector<HTMLAnchorElement>('[data-testid="span-list"] a')!;
      expect(link.getAttribute('href')).toContain('/dashboard/traces/trace-a');
      expect(link.getAttribute('href')).toContain('span=a');
      await fireEvent.click(link);
      expect(goto).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('click', stop);
    }
  });
});

describe('TracesExplorer on a phone, charts', () => {
  it('keeps the charts behind a Charts toggle, closed by default', async () => {
    render(TracesExplorer);
    await waitFor(() => expect(document.querySelector('[data-trace-link]')).not.toBeNull());
    expect(screen.queryByTestId('trace-charts-strip')).toBeNull();
    const toggle = screen.getByRole('button', { name: 'Charts' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await fireEvent.click(toggle);
    expect(screen.getByTestId('trace-charts-strip')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });

  it('puts saved views, export and live tail on one wrapping row', async () => {
    render(TracesExplorer);
    const toolbar = await screen.findByTestId('traces-toolbar');
    expect(toolbar.className).toContain('flex-wrap');
    expect(toolbar.className).not.toContain('grid-cols-1');
  });
});
