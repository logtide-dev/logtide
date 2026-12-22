import { chooseRowAction } from '$lib/test-utils/row-menu';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';

const handlers: Record<string, (p: unknown) => void> = {};
vi.mock('echarts', () => ({
  init: () => ({
    setOption: vi.fn(),
    dispose: vi.fn(),
    dispatchAction: vi.fn(),
    resize: vi.fn(),
    off: vi.fn(),
    on: (name: string, fn: (p: unknown) => void) => {
      handlers[name] = fn;
    },
  }),
}));

vi.mock('$lib/api/traces', () => ({
  tracesAPI: {
    aggregateSpans: vi.fn(),
    getSpanHeatmap: vi.fn(),
    searchSpans: vi.fn(),
    getSpanAttributeKeys: vi.fn(),
  },
}));

import { tracesAPI } from '$lib/api/traces';
import { parseTraceFilters, type TraceUrlFilters } from '$lib/utils/trace-filters';
import { chooseSelectOption } from '$lib/test-utils/select-field';
import AnalyzeTab from './AnalyzeTab.svelte';
import { createAnalyzeData } from './analyze-data.svelte';

const api = vi.mocked(tracesAPI, true) as any;

const to = new Date('2026-12-15T12:00:00.000Z');
const DAY = 86_400_000;
const range = (days: number) => ({ from: new Date(to.getTime() - days * DAY), to });

function aggregate(over: Record<string, unknown> = {}) {
  return {
    groups: [
      {
        values: ['api'],
        count: 120,
        errorCount: 3,
        errorRate: 0.025,
        avgMs: 12,
        p50Ms: 8,
        p95Ms: 40,
        p99Ms: 90,
        sumMs: 1440,
        series: [{ time: '2026-12-15T10:00:00.000Z', count: 60, errorCount: 1, errorRate: 0.01, p50Ms: 8, p95Ms: 40, p99Ms: 90 }],
      },
    ],
    totalGroups: 1,
    percentiles: 'exact',
    bucketSeconds: 3600,
    ...over,
  };
}
const BOUNDS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 30000, 60000];
const heatmap = {
  bounds: BOUNDS,
  bucketSeconds: 3600,
  cells: [{ time: '2026-12-14T12:00:00.000Z', bucket: 3, count: 10, errorCount: 1 }],
};
function span(id: string) {
  return {
    span_id: id,
    trace_id: `trace-${id}`,
    parent_span_id: null,
    service_name: 'api',
    operation_name: `GET /${id}`,
    start_time: '2026-12-15T10:00:00.000Z',
    end_time: '2026-12-15T10:00:01.000Z',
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

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mount(search = '', days = 1, over: Record<string, unknown> = {}) {
  let filters: TraceUrlFilters = parseTraceFilters(new URL(`http://localhost/dashboard/traces?tab=analyze${search}`));
  let currentRange = range(days);
  const data = createAnalyzeData();
  const onApplyRange = vi.fn();
  const onUsePreset = vi.fn();
  let projectId: string | string[] = 'p1';
  let paused = false;
  let refreshKey = 0;
  let quietRefresh = false;
  const onPeek = vi.fn();
  const list = { patch: vi.fn() };
  const props = () => ({
    projectId,
    paused,
    refreshKey,
    quietRefresh,
    range: currentRange,
    filters,
    list,
    serviceOrder: ['api'],
    data,
    onApplyRange,
    onUsePreset,
    onPeek,
    ...over,
  });
  const view = render(AnalyzeTab, props() as never);
  // The URL is the state: a patch lands in the filters and the page renders again.
  list.patch.mockImplementation(async (p: Partial<TraceUrlFilters>) => {
    filters = { ...filters, page: 'page' in p ? (p.page as number) : 1, ...p };
    await view.rerender(props() as never);
  });
  return {
    list,
    onApplyRange,
    onUsePreset,
    onPeek,
    data,
    setProject: async (id: string | string[]) => {
      projectId = id;
      await view.rerender(props() as never);
    },
    setPaused: async (on: boolean) => {
      paused = on;
      await view.rerender(props() as never);
    },
    refresh: async (quiet = false) => {
      quietRefresh = quiet;
      refreshKey += 1;
      await view.rerender(props() as never);
    },
    change: (p: Partial<TraceUrlFilters>) => list.patch(p),
    setRange: async (days: number) => {
      currentRange = range(days);
      await view.rerender(props() as never);
    },
  };
}

const calls = () => ({
  aggregate: api.aggregateSpans.mock.calls.length,
  heatmap: api.getSpanHeatmap.mock.calls.length,
  list: api.searchSpans.mock.calls.length,
});
const settle = () => new Promise((r) => setTimeout(r, 30));

describe('AnalyzeTab create alert', () => {
  beforeEach(() => {
    for (const fn of Object.values(api) as any[]) fn.mockReset();
    api.aggregateSpans.mockResolvedValue(aggregate());
    api.getSpanHeatmap.mockResolvedValue(heatmap);
    api.searchSpans.mockResolvedValue({ spans: [], total: 0 });
    api.getSpanAttributeKeys.mockResolvedValue([]);
  });

  it('EP01: seeds the dialog with the view and the value of the first group', async () => {
    const onCreateAlert = vi.fn();
    mount('&service=api&gb=service&measure=p95&kind=SERVER&attr=http.route:/x&minDuration=5', 1, {
      onCreateAlert,
      alertProjectId: 'p1',
    });
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalled());
    await settle();
    await fireEvent.click(screen.getByRole('button', { name: 'Create alert' }));
    expect(onCreateAlert).toHaveBeenCalledTimes(1);
    expect(onCreateAlert.mock.calls[0][0]).toMatchObject({
      projectId: 'p1',
      config: {
        measure: 'p95Ms',
        filters: { service: ['api'], kind: ['SERVER'], attr: 'http.route:/x', minDurationMs: 5 },
        groupBy: ['service'],
      },
      current: 40,
    });
    expect(onCreateAlert.mock.calls[0][0].notes.join(' ')).toMatch(/selected time range/);
  });

  it('EP01: a count is scaled from the range to a 5 minute window and an error rate is percent', async () => {
    const onCreateAlert = vi.fn();
    mount('&gb=service&measure=count', 1, { onCreateAlert, alertProjectId: 'p1' });
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalled());
    await settle();
    await fireEvent.click(screen.getByRole('button', { name: 'Create alert' }));
    // 120 spans over 24 hours is 0.4167 per 5 minutes
    expect(onCreateAlert.mock.calls[0][0].current).toBeCloseTo(120 / 288, 5);
    expect(onCreateAlert.mock.calls[0][0].config.measure).toBe('count');
  });

  it('EP01: current is null when no group is there', async () => {
    api.aggregateSpans.mockResolvedValue(aggregate({ groups: [], totalGroups: 0 }));
    const onCreateAlert = vi.fn();
    mount('&gb=service&measure=p95', 1, { onCreateAlert, alertProjectId: 'p1' });
    await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalled());
    await settle();
    await fireEvent.click(screen.getByRole('button', { name: 'Create alert' }));
    expect(onCreateAlert.mock.calls[0][0].current).toBeNull();
  });

  it('EP04: the button is disabled with a reason when no single project is selected', async () => {
    const onCreateAlert = vi.fn();
    mount('', 1, { onCreateAlert, alertProjectId: null });
    const button = screen.getByRole('button', { name: 'Create alert' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'Alerts watch one project at a time');
    await fireEvent.click(button);
    expect(onCreateAlert).not.toHaveBeenCalled();
  });

  it('has no button when the page does not offer alerts', () => {
    mount('');
    expect(screen.queryByRole('button', { name: 'Create alert' })).toBeNull();
  });
});

describe('AnalyzeTab', () => {
  beforeEach(() => {
    for (const fn of Object.values(api) as any[]) fn.mockReset();
    for (const k of Object.keys(handlers)) delete handlers[k];
    api.aggregateSpans.mockResolvedValue(aggregate());
    api.getSpanHeatmap.mockResolvedValue(heatmap);
    api.searchSpans.mockResolvedValue({ spans: [span('a'), span('b')], total: 2 });
    api.getSpanAttributeKeys.mockResolvedValue([]);
  });

  describe('request budget', () => {
    it('asks for the series with limit 8 and nothing else on the default view', async () => {
      mount();
      await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalledTimes(1));
      const q = api.aggregateSpans.mock.calls[0][0];
      expect(q.series).toBe(true);
      expect(q.limit).toBe(8);
      expect(calls()).toEqual({ aggregate: 1, heatmap: 0, list: 0 });
    });

    it('asks for the table with limit 20 and no series', async () => {
      mount('&viz=table');
      await waitFor(() => expect(api.aggregateSpans).toHaveBeenCalledTimes(1));
      const q = api.aggregateSpans.mock.calls[0][0];
      expect(q.series).toBeUndefined();
      expect(q.limit).toBe(20);
    });

    it('a change of view table to series refetches the aggregate only, and back again is free', async () => {
      const m = mount('&viz=table&gb=service');
      await waitFor(() => expect(screen.getByText('api')).toBeInTheDocument());
      await m.change({ viz: 'series' });
      await waitFor(() => expect(calls().aggregate).toBe(2));
      expect(api.aggregateSpans.mock.calls[1][0].series).toBe(true);
      await m.change({ viz: 'table' });
      await settle();
      expect(calls()).toEqual({ aggregate: 2, heatmap: 0, list: 0 });
    });

    it('a change of measure refetches the aggregate and not the heatmap or the list', async () => {
      const m = mount('&viz=table&spans=1');
      await waitFor(() => expect(calls()).toEqual({ aggregate: 1, heatmap: 0, list: 1 }));
      await m.change({ measure: 'p95' });
      await waitFor(() => expect(calls().aggregate).toBe(2));
      await settle();
      expect(calls()).toEqual({ aggregate: 2, heatmap: 0, list: 1 });
      expect(api.aggregateSpans.mock.calls[1][0].orderBy).toBe('p95Ms');
    });

    it('a change of group by refetches the aggregate', async () => {
      const m = mount('&viz=table');
      await waitFor(() => expect(calls().aggregate).toBe(1));
      await m.change({ groupBy: ['service'] });
      await waitFor(() => expect(calls().aggregate).toBe(2));
      expect(api.aggregateSpans.mock.calls[1][0].groupBy).toEqual(['service']);
    });

    it('a duration filter refetches the aggregate and the list', async () => {
      const m = mount('&viz=table&spans=1');
      await waitFor(() => expect(calls()).toEqual({ aggregate: 1, heatmap: 0, list: 1 }));
      await m.change({ minDuration: 50 });
      await waitFor(() => expect(calls()).toEqual({ aggregate: 2, heatmap: 0, list: 2 }));
    });

    it('a duration filter refetches the heatmap and the list', async () => {
      const m = mount('&viz=heatmap&spans=1');
      await waitFor(() => expect(calls()).toEqual({ aggregate: 0, heatmap: 1, list: 1 }));
      await m.change({ minDuration: 50 });
      await waitFor(() => expect(calls()).toEqual({ aggregate: 0, heatmap: 2, list: 2 }));
    });

    it('opening or changing the peek refetches nothing', async () => {
      const m = mount('&viz=table&spans=1');
      await waitFor(() => expect(calls()).toEqual({ aggregate: 1, heatmap: 0, list: 1 }));
      await m.list.patch({ peek: 'trace-a', spanId: 'a', page: 1 });
      await m.list.patch({ peek: 'trace-b', spanId: 'b', page: 1 });
      await settle();
      expect(calls()).toEqual({ aggregate: 1, heatmap: 0, list: 1 });
    });

    it('does not carry the Operations scope into the requests', async () => {
      mount('&viz=table&opService=billing');
      await waitFor(() => expect(calls().aggregate).toBe(1));
      expect(JSON.stringify(api.aggregateSpans.mock.calls[0][0])).not.toContain('billing');
    });
  });

  describe('stale and failing requests', () => {
    it('a slow answer never overwrites a newer one', async () => {
      const first = deferred<any>();
      api.aggregateSpans.mockReturnValueOnce(first.promise);
      const m = mount('&viz=table&gb=service');
      await waitFor(() => expect(calls().aggregate).toBe(1));
      api.aggregateSpans.mockResolvedValueOnce(aggregate({ groups: [{ ...aggregate().groups[0], values: ['newer'] }] }));
      await m.change({ minDuration: 5 });
      await waitFor(() => expect(screen.getByText('newer')).toBeInTheDocument());
      first.resolve(aggregate({ groups: [{ ...aggregate().groups[0], values: ['older'] }] }));
      await settle();
      expect(screen.queryByText('older')).toBeNull();
      expect(screen.getByText('newer')).toBeInTheDocument();
    });

    it('a timeout shows the API message with a retry in that area only', async () => {
      const err = Object.assign(new Error('This query took too long. Narrow the time range or remove the group-by.'), {
        timedOut: true,
      });
      api.searchSpans.mockRejectedValue(err);
      mount('&viz=table&gb=service&spans=1');
      await waitFor(() => expect(screen.getByText(/took too long/)).toBeInTheDocument());
      expect(screen.getAllByRole('alert')).toHaveLength(1);
      expect(screen.getByText('api')).toBeInTheDocument();
      api.searchSpans.mockResolvedValue({ spans: [span('a')], total: 1 });
      await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(screen.getByText('GET /a')).toBeInTheDocument());
      expect(calls()).toEqual({ aggregate: 1, heatmap: 0, list: 2 });
    });
  });

  describe('range limits', () => {
    it('does not ask for an attribute group by over 7 days and offers a narrower range', async () => {
      const m = mount('&viz=table&gb=attr:http.route', 8);
      await waitFor(() => expect(screen.getByText(/at most 7 days/i)).toBeInTheDocument());
      expect(calls().aggregate).toBe(0);
      await fireEvent.click(screen.getByRole('button', { name: /last 7 days/i }));
      // A relative range, so a later refresh moves it forward.
      expect(m.onUsePreset).toHaveBeenCalledWith('7d');
      expect(m.onApplyRange).not.toHaveBeenCalled();
    });

    it('allows 8 days without an attribute group by', async () => {
      mount('&viz=table&gb=service', 8);
      await waitFor(() => expect(calls().aggregate).toBe(1));
    });

    it('asks for nothing over 31 days, for any area', async () => {
      mount('&viz=heatmap&spans=1', 32);
      await waitFor(() => expect(screen.getAllByText(/at most 31 days/i).length).toBeGreaterThan(0));
      expect(calls()).toEqual({ aggregate: 0, heatmap: 0, list: 0 });
      expect(screen.getAllByRole('button', { name: /last 30 days/i }).length).toBeGreaterThan(0);
    });

    it('sends the request once the range is narrowed', async () => {
      const m = mount('&viz=table&gb=attr:http.route', 8);
      await waitFor(() => expect(screen.getByText(/at most 7 days/i)).toBeInTheDocument());
      await m.setRange(7);
      await waitFor(() => expect(calls().aggregate).toBe(1));
    });
  });

  describe('heatmap and spans', () => {
    it('a drag hands range and filters to the page in one call and patches nothing itself', async () => {
      const m = mount('&viz=heatmap');
      await waitFor(() => expect(handlers.brushSelected).toBeTypeOf('function'));
      handlers.brushSelected({ batch: [{ areas: [{ coordRange: [[2, 4], [3, 5]] }] }] });
      await waitFor(() => expect(m.onApplyRange).toHaveBeenCalledTimes(1));
      expect(m.onApplyRange.mock.calls[0][2]).toEqual({ minDuration: 6, maxDuration: 50, spansOpen: true });
      expect(m.list.patch).not.toHaveBeenCalled();
    });

    it('M6: with the errors view on, a drag opens the error spans', async () => {
      const m = mount('&viz=heatmap');
      await fireEvent.click(screen.getByRole('button', { name: 'Errors' }));
      await waitFor(() => expect(handlers.brushSelected).toBeTypeOf('function'));
      handlers.brushSelected({ batch: [{ areas: [{ coordRange: [[2, 4], [3, 5]] }] }] });
      await waitFor(() => expect(m.onApplyRange).toHaveBeenCalledTimes(1));
      expect(m.onApplyRange.mock.calls[0][2]).toMatchObject({ status: 'errors', spansOpen: true });
    });

    it('a click on a span row opens the peek on that span', async () => {
      const m = mount('&viz=table&spans=1');
      const row = await waitFor(() => {
        const el = document.querySelector<HTMLElement>('[data-span-id="b"]');
        expect(el).not.toBeNull();
        return el!;
      });
      await fireEvent.click(row);
      expect(m.onPeek).toHaveBeenCalledWith('trace-b', 'b');
    });

    it('view spans of a group filters to it and opens the list', async () => {
      const m = mount('&viz=table&gb=service');
      await screen.findByRole('button', { name: 'Actions for api' });
      await chooseRowAction('api', 'View spans');
      expect(m.list.patch).toHaveBeenCalledWith({ services: ['api'], spansOpen: true });
    });

    it('the Hide spans button closes the list', async () => {
      const m = mount('&viz=table&spans=1');
      await fireEvent.click(await screen.findByRole('button', { name: /hide spans/i }));
      expect(m.list.patch).toHaveBeenCalledWith({ spansOpen: false });
    });
  });

  describe('copy', () => {
    it('hints at approximate percentiles', async () => {
      api.aggregateSpans.mockResolvedValue(aggregate({ percentiles: 'approximate' }));
      mount('&measure=p95');
      expect(await screen.findByText(/percentiles are approximate/i)).toBeInTheDocument();
    });

    it('says so when the project has no spans', async () => {
      api.aggregateSpans.mockResolvedValue(aggregate({ groups: [], totalGroups: 0 }));
      mount('&viz=table');
      expect(await screen.findByText('No spans in this range')).toBeInTheDocument();
    });

    it('labels a service filter as a span service with a chip that removes it', async () => {
      const m = mount('&viz=table&service=api');
      const chip = await screen.findByText('Span service: api');
      expect(chip).toBeInTheDocument();
      await fireEvent.click(screen.getByRole('button', { name: 'Remove Span service: api' }));
      expect(m.list.patch).toHaveBeenCalledWith({ services: [] });
    });

    it('keeps the controls to the point: no trace id box, a Span service chip, three views', async () => {
      mount('&viz=table');
      expect(screen.queryByLabelText('Trace id')).toBeNull();
      const group = screen.getByRole('group', { name: 'View' });
      expect(within(group).getAllByRole('button').map((b) => b.textContent?.trim())).toEqual([
        'Series',
        'Table',
        'Heatmap',
      ]);
    });

    it('changes the measure from the select', async () => {
      const m = mount('&viz=table');
      await chooseSelectOption(screen.getByRole('combobox', { name: 'Measure' }), 'p99');
      expect(m.list.patch).toHaveBeenCalledWith({ measure: 'p99' });
    });
  });
});

describe('AnalyzeTab final fix wave', () => {
  beforeEach(() => {
    for (const fn of Object.values(api) as any[]) fn.mockReset();
    api.aggregateSpans.mockResolvedValue(aggregate());
    api.getSpanHeatmap.mockResolvedValue(heatmap);
    api.searchSpans.mockResolvedValue({ spans: [span('a'), span('b')], total: 2 });
    api.getSpanAttributeKeys.mockResolvedValue([]);
  });

  it('asks for nothing while a range navigation is pending, then once', async () => {
    const m = mount('&viz=table&gb=service');
    await waitFor(() => expect(calls().aggregate).toBe(1));
    await m.setPaused(true);
    await m.setRange(2);
    await m.change({ minDuration: 5 });
    await settle();
    expect(calls().aggregate).toBe(1);
    await m.setPaused(false);
    await waitFor(() => expect(calls().aggregate).toBe(2));
    await settle();
    expect(calls().aggregate).toBe(2);
  });

  it('I10: a refresh asks again for an unchanged range, and the tab has no refresh button of its own', async () => {
    const m = mount('&viz=table&spans=1&gb=service');
    await waitFor(() => expect(calls()).toEqual({ aggregate: 1, heatmap: 0, list: 1 }));
    await m.refresh();
    await waitFor(() => expect(calls()).toEqual({ aggregate: 2, heatmap: 0, list: 2 }));
    expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull();
  });

  it('M8: shows nothing of the old project after a switch, and nothing to click', async () => {
    const m = mount('&viz=table&spans=1&gb=service');
    await waitFor(() => expect(document.querySelector('[data-span-id="a"]')).not.toBeNull());
    const slow = deferred<any>();
    api.aggregateSpans.mockReturnValue(slow.promise);
    api.searchSpans.mockReturnValue(deferred<any>().promise);
    await m.setProject('p2');
    await waitFor(() => expect(calls().aggregate).toBe(2));
    expect(document.querySelector('[data-span-id="a"]')).toBeNull();
    expect(screen.queryByText('api')).toBeNull();
  });

  it('asks for the whole list of projects, and the same projects in another order are not a new scope', async () => {
    const m = mount('&viz=table&spans=1&gb=service');
    await m.setProject(['p1', 'p2']);
    await waitFor(() => expect(calls().aggregate).toBe(2));
    expect(api.aggregateSpans).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: ['p1', 'p2'] }));
    expect(api.searchSpans).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: ['p1', 'p2'] }));
    await waitFor(() => expect(document.querySelector('[data-span-id="a"]')).not.toBeNull());
    await m.setProject(['p2', 'p1']);
    await settle();
    // The answer stays on screen: it was asked for the same set.
    expect(document.querySelector('[data-span-id="a"]')).not.toBeNull();
  });

  it('M5: the series is drawn on the range it was answered for, not the new one', async () => {
    const slow = deferred<any>();
    const m = mount('&viz=series', 1);
    await waitFor(() => expect(m.data.series.meta).not.toBeNull());
    const first = m.data.series.meta!;
    api.aggregateSpans.mockReturnValue(slow.promise);
    await m.setRange(30);
    await waitFor(() => expect(m.data.series.loading).toBe(true));
    expect(m.data.series.meta).toBe(first);
    expect(m.data.series.meta!.to.getTime() - m.data.series.meta!.from.getTime()).toBe(DAY);
    slow.resolve(aggregate());
    await waitFor(() => expect(m.data.series.meta!.to.getTime() - m.data.series.meta!.from.getTime()).toBe(30 * DAY));
  });

  it('M11: the span list sorts by start or duration from its header', async () => {
    const m = mount('&viz=table&spans=1&gb=service');
    const header = await screen.findByRole('button', { name: /^Duration/ });
    await fireEvent.click(header);
    expect(m.list.patch).toHaveBeenCalledWith({ sortBy: 'duration', sortOrder: 'desc' });
  });
});

describe('AnalyzeTab estimated responses', () => {
  const estimatedGroup = { ...aggregate().groups[0], count: 1234.4, stored: 124, estimated: true };

  beforeEach(() => {
    for (const fn of Object.values(api) as any[]) fn.mockReset();
    api.aggregateSpans.mockResolvedValue(aggregate({ estimated: true, groups: [estimatedGroup] }));
    api.getSpanHeatmap.mockResolvedValue({ ...heatmap, estimated: true });
    api.searchSpans.mockResolvedValue({ spans: [], total: 0 });
    api.getSpanAttributeKeys.mockResolvedValue([]);
  });

  it('marks the table and says how many spans are stored', async () => {
    mount('&viz=table&gb=service');
    expect(await screen.findByText('~1,234')).toBeInTheDocument();
    expect(screen.getByTestId('estimated-hint')).toHaveTextContent('124 spans are stored');
  });

  it('shows the hint under the series chart', async () => {
    mount('&viz=series&gb=service');
    expect(await screen.findByTestId('estimated-hint')).toHaveTextContent('Estimated from a sampled project.');
  });

  it('shows the hint under the heatmap', async () => {
    mount('&viz=heatmap');
    expect(await screen.findByTestId('estimated-hint')).toBeInTheDocument();
  });

  it('shows nothing about estimates for an ordinary response', async () => {
    api.aggregateSpans.mockResolvedValue(aggregate());
    mount('&viz=table&gb=service');
    await screen.findByText('120');
    expect(screen.queryByTestId('estimated-hint')).toBeNull();
  });
});

describe('AnalyzeTab auto-refresh ticks', () => {
  beforeEach(() => {
    for (const fn of Object.values(api) as any[]) fn.mockReset();
    api.aggregateSpans.mockResolvedValue(aggregate());
    api.getSpanHeatmap.mockResolvedValue(heatmap);
    api.searchSpans.mockResolvedValue({ spans: [span('a')], total: 1 });
    api.getSpanAttributeKeys.mockResolvedValue([]);
  });

  it('keep the heatmap when they fail, and clear an earlier error when they work', async () => {
    const m = mount('&viz=heatmap');
    await waitFor(() => expect(m.data.heatmap.data).not.toBeNull());
    const slow = deferred<any>();
    api.getSpanHeatmap.mockReturnValueOnce(slow.promise);
    await m.refresh(true);
    expect(calls().heatmap).toBe(2);
    expect(m.data.heatmap.loading).toBe(false);
    slow.reject(new Error('boom'));
    await settle();
    expect(m.data.heatmap.error).toBeNull();
    expect(m.data.heatmap.data).not.toBeNull();

    api.getSpanHeatmap.mockRejectedValueOnce(new Error('boom'));
    await m.refresh();
    await waitFor(() => expect(m.data.heatmap.error).toBe('boom'));
    await m.refresh(true);
    await waitFor(() => expect(m.data.heatmap.error).toBeNull());
  });

  it('a filter change after a tick still shows its loading state', async () => {
    const m = mount('&viz=table&gb=service');
    await waitFor(() => expect(m.data.table.data).not.toBeNull());
    await m.refresh(true);
    await settle();
    api.aggregateSpans.mockReturnValueOnce(new Promise(() => {}));
    await m.change({ minDuration: 5 });
    expect(m.data.table.loading).toBe(true);
  });

  it('keep the isolated series', async () => {
    const group = { ...aggregate().groups[0], series: [{ time: '2026-12-14T12:00:00.000Z', count: 1, errorCount: 0 }] };
    api.aggregateSpans.mockImplementation(async () => aggregate({ groups: [{ ...group }] as never }));
    const m = mount('&gb=service');
    const legend = () => within(screen.getByRole('list', { name: 'Series' })).getAllByRole('button')[0];
    await screen.findByRole('list', { name: 'Series' });
    await fireEvent.click(legend());
    expect(legend()).toHaveAttribute('aria-pressed', 'true');
    await m.refresh(true);
    await settle();
    expect(calls().aggregate).toBe(2);
    expect(legend()).toHaveAttribute('aria-pressed', 'true');
  });
});
