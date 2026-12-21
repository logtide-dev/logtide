import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

const copyToClipboard = vi.hoisted(() => vi.fn(async (_value: string) => true));
vi.mock('$lib/utils/clipboard', () => ({ copyToClipboard }));

vi.mock('$lib/stores/organization', async () => {
  const { writable } = await import('svelte/store');
  return { currentOrganization: writable({ id: 'o1', name: 'Org' }) };
});

vi.mock('$lib/api/traces', () => ({
  tracesAPI: {
    getTrace: vi.fn(),
    getTraceSpans: vi.fn(),
    getErrorGroupsByTrace: vi.fn(),
    getSpanLogs: vi.fn(),
    getSpanRank: vi.fn(),
  },
}));

import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';
import { tracesAPI } from '$lib/api/traces';
import { page } from '$app/state';
import { goto } from '$app/navigation';
import { get } from 'svelte/store';
import { shortcutsStore } from '$lib/stores/shortcuts';
import { formatKey } from '$lib/utils/keyboard';
import { chooseSelectOption } from '$lib/test-utils/select-field';
import TraceView from './TraceView.svelte';

const api = vi.mocked(tracesAPI, true) as any;

function makeTrace(id: string, op = 'GET /x') {
  return {
    trace_id: id,
    service_name: 'api',
    root_service_name: 'api',
    root_operation_name: op,
    start_time: '2026-10-22T10:00:00.000Z',
    end_time: '2026-10-22T10:00:01.000Z',
    duration_ms: 1000,
    span_count: 1,
    error: false,
  };
}

function makeSpan(id: string, traceId: string, op: string) {
  return {
    span_id: id,
    trace_id: traceId,
    parent_span_id: null,
    service_name: 'api',
    operation_name: op,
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

function mockTrace(id: string, op: string) {
  api.getTrace.mockResolvedValueOnce(makeTrace(id, op));
  api.getTraceSpans.mockResolvedValueOnce({ spans: [makeSpan(`s-${id}`, id, op)], total: 1 });
}

function at(search: string) {
  (page as { url: URL }).url = new URL('http://localhost/dashboard/traces/t1' + search);
}

const gotoMock = vi.mocked(goto);

function lastGoto(): URL {
  const calls = gotoMock.mock.calls;
  return new URL(String(calls[calls.length - 1][0]), 'http://localhost');
}

beforeEach(() => {
  vi.clearAllMocks();
  at('?project=p1');
  api.getTrace.mockReset();
  api.getTraceSpans.mockReset();
  api.getErrorGroupsByTrace.mockReset();
  api.getErrorGroupsByTrace.mockResolvedValue([]);
  api.getSpanRank.mockReset();
  api.getSpanRank.mockResolvedValue({ below: 0, equal: 0, total: 0 });
  try {
    localStorage.clear();
    sessionStorage.clear();
  } catch {
    // ignore
  }
});

describe('TraceView', () => {
  it('reloads trace and spans when traceId changes', async () => {
    mockTrace('trace-one', 'first-op');
    const { rerender } = render(TraceView, { traceId: 'trace-one', projectId: 'p1' });
    expect(await screen.findAllByText('first-op')).not.toHaveLength(0);

    mockTrace('trace-two', 'second-op');
    await rerender({ traceId: 'trace-two', projectId: 'p1' });
    expect((await screen.findAllByText('second-op')).length).toBeGreaterThan(0);
    expect(api.getTrace).toHaveBeenCalledTimes(2);
    expect(api.getTrace).toHaveBeenLastCalledWith('trace-two', 'p1');
  });

  it('the refresh button loads the trace again without the spinner, and the embedded view has none', async () => {
    mockTrace('t1', 'checkout');
    const view = render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    expect(screen.queryByTestId('refresh-interval')).toBeNull();
    mockTrace('t1', 'checkout again');
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(api.getTrace).toHaveBeenCalledTimes(2));
    expect((await screen.findAllByText('checkout again')).length).toBeGreaterThan(0);
    view.unmount();

    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1', embedded: true });
    await screen.findAllByText('checkout');
    expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull();
  });

  it('ignores a slow response of the previous trace', async () => {
    const slowTrace = deferred<any>();
    const slowSpans = deferred<any>();
    api.getTrace.mockReturnValueOnce(slowTrace.promise);
    api.getTraceSpans.mockReturnValueOnce(slowSpans.promise);
    const { rerender } = render(TraceView, { traceId: 'old', projectId: 'p1' });

    mockTrace('new', 'new-op');
    await rerender({ traceId: 'new', projectId: 'p1' });
    expect((await screen.findAllByText('new-op')).length).toBeGreaterThan(0);

    slowTrace.resolve(makeTrace('old', 'old-op'));
    slowSpans.resolve({ spans: [makeSpan('s-old', 'old', 'old-op')], total: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('old-op')).toBeNull();
  });

  it('shows the span panel beside the waterfall after selecting a span', async () => {
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    expect(screen.queryByLabelText('Span details')).toBeNull();
    await fireEvent.click(document.querySelector('[data-span-row]') as HTMLElement);
    expect(await screen.findByLabelText('Span details')).toBeInTheDocument();
    expect(document.querySelector('[data-span-row]')).not.toBeNull();
  });

  it('View logs links to /dashboard/logs with q=trace, project and the padded window', async () => {
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    const link = await screen.findByRole('link', { name: /View logs/ });
    const url = new URL(link.getAttribute('href')!, 'http://x');
    expect(url.pathname).toBe('/dashboard/logs');
    expect(url.searchParams.get('q')).toBe('trace:t1');
    expect(url.searchParams.get('project')).toBe('p1');
    expect(url.searchParams.get('from')).toBe('2026-10-22T09:55:00.000Z');
    expect(url.searchParams.get('to')).toBe('2026-10-22T10:05:01.000Z');
  });

  it('Back to traces uses the remembered list state', async () => {
    const mod = await import('$lib/utils/trace-filters');
    mod.rememberTraceListState(new URL('http://localhost/dashboard/traces/analyze?project=p1&service=api'));
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    const crumb = screen.getByRole('link', { name: 'Traces' });
    expect(crumb.getAttribute('href')).toBe('/dashboard/traces/analyze?project=p1&service=api');
  });

  it('back button goes to the list of the project when no list state is remembered', async () => {
    sessionStorage.clear();
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    expect(screen.getByRole('link', { name: 'Back to traces' }).getAttribute('href')).toBe('/dashboard/traces?project=p1');
  });

  it('shows Trace not found for a 404', async () => {
    api.getTrace.mockRejectedValueOnce(new Error('Failed to fetch trace: Not Found'));
    api.getTraceSpans.mockRejectedValueOnce(new Error('Failed to fetch trace spans: Not Found'));
    render(TraceView, { traceId: 'missing', projectId: 'p1' });
    expect(await screen.findByText('Trace not found')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to traces' })).toBeInTheDocument();
  });

  it('selects the span named by ?span= once the spans arrive', async () => {
    at('?project=p1&span=s-t1');
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    expect(await screen.findByLabelText('Span details')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'checkout', level: 2 })).toBeInTheDocument();
  });

  it('drops an unknown ?span= from the url and keeps the other params', async () => {
    at('?project=p1&span=nope&range=24h');
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    await waitFor(() => expect(gotoMock).toHaveBeenCalled());
    const url = lastGoto();
    expect(url.pathname).toBe('/dashboard/traces/t1');
    expect(url.searchParams.has('span')).toBe(false);
    expect(url.searchParams.get('project')).toBe('p1');
    expect(url.searchParams.get('range')).toBe('24h');
    expect(gotoMock.mock.calls[gotoMock.mock.calls.length - 1][1]).toEqual({
      replaceState: true,
      keepFocus: true,
      noScroll: true,
    });
    expect(screen.queryByLabelText('Span details')).toBeNull();
  });

  it('does not touch the url when nothing changed', async () => {
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    await new Promise((r) => setTimeout(r, 20));
    expect(gotoMock).not.toHaveBeenCalled();
  });

  it('writes ?span= when a span is selected and clears it on close', async () => {
    at('?project=p1&range=24h');
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    await fireEvent.click(document.querySelector('[data-span-row]') as HTMLElement);
    await waitFor(() => expect(gotoMock).toHaveBeenCalled());
    let url = lastGoto();
    expect(url.searchParams.get('span')).toBe('s-t1');
    expect(url.searchParams.get('range')).toBe('24h');
    expect(url.searchParams.get('project')).toBe('p1');

    gotoMock.mockClear();
    await fireEvent.click(screen.getByRole('button', { name: 'Close span panel' }));
    await waitFor(() => expect(gotoMock).toHaveBeenCalled());
    url = lastGoto();
    expect(url.searchParams.has('span')).toBe(false);
    expect(screen.queryByLabelText('Span details')).toBeNull();
  });

  it('clicking the selected row again keeps the span open', async () => {
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    const row = document.querySelector('[data-span-row]') as HTMLElement;
    await fireEvent.click(row);
    await fireEvent.click(row);
    expect(await screen.findByLabelText('Span details')).toBeInTheDocument();
  });

  it('opens the flame graph for ?view=flame and writes the view when it changes', async () => {
    at('?project=p1&view=flame');
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    expect(await screen.findByTestId('flame-scroll')).toBeInTheDocument();
    expect(screen.queryByTestId('waterfall-scroll')).toBeNull();

    const tab = screen.getByRole('tab', { name: 'Waterfall' });
    await fireEvent.mouseDown(tab);
    await fireEvent.click(tab);
    await waitFor(() => expect(screen.getByTestId('waterfall-scroll')).toBeInTheDocument());
    await waitFor(() => expect(lastGoto().searchParams.has('view')).toBe(false));
  });

  it('ignores an unknown ?view= value', async () => {
    at('?project=p1&view=bogus');
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    expect(await screen.findByTestId('waterfall-scroll')).toBeInTheDocument();
  });

  it('bottom dock caps the view area only while a span panel is open, right dock never does', async () => {
    localStorage.setItem('logtide_trace_dock', 'bottom');
    mockTrace('t1', 'checkout');
    const { unmount } = render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    const area = () => screen.getByTestId('trace-view-area');
    // No panel open: the view keeps its full height.
    expect(area().className).not.toContain('45dvh');
    await fireEvent.click(document.querySelector('[data-span-row]') as HTMLElement);
    await screen.findByTestId('span-dock');
    expect(area().className).toContain('45dvh');
    expect(area().className).toContain('[&>*]:overflow-auto');
    unmount();
    localStorage.setItem('logtide_trace_dock', 'right');
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    await fireEvent.click(document.querySelector('[data-span-row]') as HTMLElement);
    await screen.findByTestId('span-dock');
    expect(area().className).not.toContain('45dvh');
  });

  it('Copy link keeps the selected span and the view', async () => {
    at('?project=p1&view=flame&span=s-t1');
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findByTestId('flame-scroll');
    await fireEvent.click(await screen.findByRole('button', { name: 'Copy link' }));
    await waitFor(() => expect(copyToClipboard).toHaveBeenCalled());
    const copied = new URL(copyToClipboard.mock.calls[0][0]);
    expect(copied.pathname).toBe('/dashboard/traces/t1');
    expect(copied.searchParams.get('project')).toBe('p1');
    expect(copied.searchParams.get('span')).toBe('s-t1');
    expect(copied.searchParams.get('view')).toBe('flame');
  });

  it('fetches the rank of the root once for the header and the panel', async () => {
    at('?project=p1&span=s-t1');
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    expect(await screen.findByLabelText('Span details')).toBeInTheDocument();
    await waitFor(() => expect(api.getSpanRank).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(api.getSpanRank).toHaveBeenCalledTimes(1);
  });

  it('docks the panel at the bottom when that preference is stored', async () => {
    localStorage.setItem('logtide_trace_dock', 'bottom');
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    await fireEvent.click(document.querySelector('[data-span-row]') as HTMLElement);
    const dock = await screen.findByTestId('span-dock');
    expect(dock.getAttribute('data-dock')).toBe('bottom');
  });

  it('moves the panel to the bottom from the Dock select and remembers it', async () => {
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    await fireEvent.click(document.querySelector('[data-span-row]') as HTMLElement);
    expect((await screen.findByTestId('span-dock')).getAttribute('data-dock')).toBe('right');
    await chooseSelectOption(screen.getByRole('combobox', { name: 'Dock' }), 'Dock bottom');
    await waitFor(() => expect(screen.getByTestId('span-dock').getAttribute('data-dock')).toBe('bottom'));
    expect(localStorage.getItem('logtide_trace_dock')).toBe('bottom');
  });

  it('keeps pins per project: the state is rebuilt when the project changes', async () => {
    localStorage.setItem('logtide_trace_pins:p1', JSON.stringify(['pin.one']));
    localStorage.setItem('logtide_trace_pins:p2', JSON.stringify(['pin.two']));
    mockTrace('t1', 'checkout');
    const { rerender } = render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    expect(screen.getByTitle('pin.one')).toBeInTheDocument();

    mockTrace('t1', 'checkout');
    await rerender({ traceId: 't1', projectId: 'p2' });
    await waitFor(() => expect(screen.getByTitle('pin.two')).toBeInTheDocument());
    expect(screen.queryByTitle('pin.one')).toBeNull();
  });

  it('shows the legend and points to the shortcut help', async () => {
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    const footer = screen.getByTestId('trace-footer');
    expect(footer.textContent).toContain('all shortcuts');
    expect(footer.textContent).toContain('critical path');
    expect(footer.textContent).toContain('solid part: self time');
    expect(footer.textContent).not.toContain('dark part');
  });

  it('an error-group lookup failure does not break the page', async () => {
    mockTrace('t1', 'checkout');
    api.getErrorGroupsByTrace.mockReset();
    api.getErrorGroupsByTrace.mockRejectedValue(new Error('boom'));
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    expect((await screen.findAllByText('checkout')).length).toBeGreaterThan(0);
    await waitFor(() => expect(api.getErrorGroupsByTrace).toHaveBeenCalledWith('t1', 'p1', 'o1'));
    expect(screen.queryByText('Trace not found')).toBeNull();
  });
});

describe('TraceView keyboard shortcuts', () => {
  const T0 = Date.parse('2026-10-22T10:00:00.000Z');

  function tree() {
    const root = makeSpan('root', 't1', 'checkout');
    const failing = {
      ...makeSpan('bad', 't1', 'charge'),
      parent_span_id: 'root',
      start_time: new Date(T0 + 200).toISOString(),
      end_time: new Date(T0 + 600).toISOString(),
      duration_ms: 400,
      status_code: 'ERROR',
    };
    api.getTrace.mockResolvedValueOnce(makeTrace('t1', 'checkout'));
    api.getTraceSpans.mockResolvedValueOnce({ spans: [root, failing], total: 2 });
  }

  const press = (key: string, init: KeyboardEventInit = {}, target: Element = document.body) =>
    fireEvent.keyDown(target, { key, ...init });

  beforeEach(() => {
    shortcutsStore.install();
  });

  afterEach(() => {
    shortcutsStore.uninstall();
  });

  function tracesShortcuts() {
    return get(shortcutsStore.shortcuts).filter((s) => s.scope === 'traces');
  }

  it('registers the page keys in scope traces with labels and categories, and removes them on destroy', async () => {
    tree();
    const { unmount } = render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    const mine = tracesShortcuts();
    expect(mine.map((s) => s.combo).sort()).toEqual(
      ['/', 'a', 'c', 'd', 'e', 'f', 'n', 's', 'shift+e', 'shift+n', 'w'].sort(),
    );
    for (const s of mine) {
      expect(s.label.length).toBeGreaterThan(3);
      expect(['navigation', 'actions', 'search', 'time']).toContain(s.category);
    }
    expect(get(shortcutsStore).activeScope).toBe('traces');
    unmount();
    expect(tracesShortcuts()).toEqual([]);
  });

  it('collides with no global shortcut', async () => {
    tree();
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    const globals = get(shortcutsStore.shortcuts).filter((s) => s.scope === 'global');
    expect(globals.length).toBeGreaterThan(0);
    const taken = new Set(globals.map((s) => s.combo));
    for (const s of tracesShortcuts()) expect(taken.has(s.combo)).toBe(false);
  });

  it('the footer lists exactly the registered keys', async () => {
    tree();
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    const footer = screen.getByTestId('trace-footer');
    const shown = [...footer.querySelectorAll('kbd')].map((k) => k.textContent?.trim());
    const registered = tracesShortcuts().map((s) => formatKey(s.combo));
    expect(shown.filter((k) => k !== '?').sort()).toEqual([...registered].sort());
    expect(shown).toContain('?');
  });

  it('outside the waterfall the footer leaves out the level keys and e does nothing', async () => {
    at('?project=p1&view=flame');
    tree();
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findByTestId('flame-scroll');
    const footer = screen.getByTestId('trace-footer');
    expect(footer.textContent).not.toContain('expand / collapse level');
    expect(footer.textContent).toContain('critical path');
    await press('e', { shiftKey: true });
    const tab = screen.getByRole('tab', { name: 'Waterfall' });
    await fireEvent.mouseDown(tab);
    await fireEvent.click(tab);
    await waitFor(() => expect(screen.getByTestId('waterfall-scroll')).toBeInTheDocument());
    expect(document.querySelectorAll('[data-span-row]')).toHaveLength(2);
    expect(screen.getByTestId('trace-footer').textContent).toContain('expand / collapse level');
  });

  it('c toggles the critical path, but typing c in the search box does not', async () => {
    tree();
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    const chip = screen.getByRole('button', { name: 'Critical path' });
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    await press('c');
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    const input = screen.getByRole('searchbox', { name: 'Search spans' });
    await press('c', {}, input);
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    await press('c');
    expect(chip.getAttribute('aria-pressed')).toBe('false');
  });

  it('/ focuses the search box', async () => {
    tree();
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    await press('/');
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search spans' }));
  });

  it('n and shift+n walk the failing spans', async () => {
    tree();
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    await press('n');
    expect(await screen.findByLabelText('Span details')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'charge', level: 2 })).toBeInTheDocument();
    await press('n', { shiftKey: true });
    expect(screen.getByRole('heading', { name: 'charge', level: 2 })).toBeInTheDocument();
  });

  it('w and s zoom, a and d pan, f fits', async () => {
    tree();
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    const slider = () => screen.getByRole('slider', { name: 'Visible time window' });
    await press('w');
    const zoomedFrom = Number(slider().getAttribute('aria-valuenow'));
    expect(zoomedFrom).toBeGreaterThan(0);
    await press('d');
    expect(Number(slider().getAttribute('aria-valuenow'))).toBeGreaterThan(zoomedFrom);
    await press('a');
    expect(Number(slider().getAttribute('aria-valuenow'))).toBe(zoomedFrom);
    await press('s');
    await press('f');
    expect(Number(slider().getAttribute('aria-valuenow'))).toBe(0);
  });

  it('e and shift+e open and close one level', async () => {
    tree();
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    expect(screen.getAllByText('charge').length).toBeGreaterThan(0);
    await press('e', { shiftKey: true });
    await waitFor(() => expect(screen.queryByText('charge')).toBeNull());
    await press('e');
    await waitFor(() => expect(screen.getAllByText('charge').length).toBeGreaterThan(0));
  });

  it('Escape closes the span panel', async () => {
    tree();
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    await fireEvent.click(document.querySelector('[data-span-row]') as HTMLElement);
    expect(await screen.findByLabelText('Span details')).toBeInTheDocument();
    await press('Escape');
    await waitFor(() => expect(screen.queryByLabelText('Span details')).toBeNull());
  });
});

describe('TraceView embedded', () => {
  const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });
  const T0 = Date.parse('2026-10-22T10:00:00.000Z');

  function tree() {
    const root = makeSpan('root', 't1', 'checkout');
    const child = {
      ...makeSpan('kid', 't1', 'charge'),
      parent_span_id: 'root',
      start_time: new Date(T0 + 200).toISOString(),
      end_time: new Date(T0 + 600).toISOString(),
      duration_ms: 400,
    };
    api.getTrace.mockResolvedValueOnce(makeTrace('t1', 'checkout'));
    api.getTraceSpans.mockResolvedValueOnce({ spans: [root, child], total: 2 });
  }

  it('renders the trace without the page header, breadcrumb or back button', async () => {
    mockTrace('t1', 'checkout');
    const titlesBefore = document.querySelectorAll('title').length;
    render(TraceView, { traceId: 't1', projectId: 'p1', embedded: true });
    expect((await screen.findAllByText('checkout')).length).toBeGreaterThan(0);
    expect(screen.queryByLabelText('Breadcrumb')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Back to traces' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Back to traces' })).toBeNull();
    expect(document.querySelectorAll('title')).toHaveLength(titlesBefore);
    expect(screen.getByTestId('trace-header')).toBeInTheDocument();
  });

  it('keeps the standalone breadcrumb when the prop is absent', async () => {
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findAllByText('checkout');
    expect(screen.getByLabelText('Breadcrumb')).toBeInTheDocument();
  });

  it('never calls goto: selecting a span and changing the view leave the url alone', async () => {
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1', embedded: true });
    await screen.findAllByText('checkout');
    await fireEvent.click(document.querySelector('[data-span-row]') as HTMLElement);
    expect(await screen.findByLabelText('Span details')).toBeInTheDocument();
    const tab = screen.getByRole('tab', { name: 'Flame graph' });
    await fireEvent.mouseDown(tab);
    await fireEvent.click(tab);
    await new Promise((r) => setTimeout(r, 20));
    expect(gotoMock).not.toHaveBeenCalled();
  });

  it('ignores ?span= and ?view= of the page url (the list uses view for a saved view id)', async () => {
    at('?project=p1&view=0b0b0b0b-1111-4222-8333-444444444444&span=s-t1');
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1', embedded: true });
    await screen.findAllByText('checkout');
    expect(screen.queryByLabelText('Span details')).toBeNull();
    expect(screen.getByTestId('waterfall-scroll')).toBeInTheDocument();
    expect(gotoMock).not.toHaveBeenCalled();
  });

  it('shows the inline not-available state for a 404, with no back button', async () => {
    api.getTrace.mockRejectedValueOnce(httpError(404, 'Failed to fetch trace: '));
    api.getTraceSpans.mockRejectedValueOnce(httpError(404, 'Failed to fetch trace spans: '));
    render(TraceView, { traceId: 'gone', projectId: 'p1', embedded: true });
    expect(await screen.findByText('This trace is no longer available')).toBeInTheDocument();
    expect(screen.getByText('It may have been removed by retention.')).toBeInTheDocument();
    expect(screen.queryByText('Trace not found')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Back to traces' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Back to traces' })).toBeNull();
  });

  it('a 500 is not reported as a deleted trace: error text, Retry reloads, Close closes', async () => {
    const onClose = vi.fn();
    api.getTrace.mockRejectedValueOnce(httpError(500, 'Failed to fetch trace: Internal Server Error'));
    api.getTraceSpans.mockRejectedValueOnce(httpError(500, 'Failed to fetch trace spans: Internal Server Error'));
    render(TraceView, { traceId: 't1', projectId: 'p1', embedded: true, onClose });
    expect(await screen.findByText('Could not load this trace')).toBeInTheDocument();
    expect(screen.getByText(/Internal Server Error/)).toBeInTheDocument();
    expect(screen.queryByText('This trace is no longer available')).toBeNull();
    mockTrace('t1', 'checkout');
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect((await screen.findAllByText('checkout')).length).toBeGreaterThan(0);
    expect(api.getTrace).toHaveBeenCalledTimes(2);
  });

  it('a network failure shows the load error with Retry and Close', async () => {
    const onClose = vi.fn();
    api.getTrace.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    api.getTraceSpans.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(TraceView, { traceId: 't1', projectId: 'p1', embedded: true, onClose });
    expect(await screen.findByText('Could not load this trace')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('hides the attribute filter controls without a handler and shows them with one', async () => {
    mockTrace('t1', 'checkout');
    const first = render(TraceView, { traceId: 't1', projectId: 'p1', embedded: true });
    await screen.findAllByText('checkout');
    await fireEvent.click(document.querySelector('[data-span-row]') as HTMLElement);
    await screen.findByLabelText('Span details');
    expect(screen.queryAllByLabelText('Filter by http.method')).toHaveLength(0);
    expect(screen.queryAllByLabelText('Exclude http.method')).toHaveLength(0);
    first.unmount();
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1', embedded: true, onFilterTraces: vi.fn() });
    await screen.findAllByText('checkout');
    await fireEvent.click(document.querySelector('[data-span-row]') as HTMLElement);
    await screen.findByLabelText('Span details');
    expect(screen.queryAllByLabelText('Filter by http.method').length).toBeGreaterThan(0);
  });

  it('offers a Close action on the not-available state when onClose is given', async () => {
    const onClose = vi.fn();
    api.getTrace.mockResolvedValueOnce(null);
    api.getTraceSpans.mockResolvedValueOnce(null);
    render(TraceView, { traceId: 'gone', projectId: 'p1', embedded: true, onClose });
    await fireEvent.click(await screen.findByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('onSpanChange reports the selected span id and null on close', async () => {
    const onSpanChange = vi.fn();
    mockTrace('t1', 'checkout');
    render(TraceView, { traceId: 't1', projectId: 'p1', embedded: true, onSpanChange });
    await screen.findAllByText('checkout');
    expect(onSpanChange).not.toHaveBeenCalled();
    await fireEvent.click(document.querySelector('[data-span-row]') as HTMLElement);
    await waitFor(() => expect(onSpanChange).toHaveBeenLastCalledWith('s-t1'));
    await fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(onSpanChange).toHaveBeenLastCalledWith(null));
    expect(onSpanChange).toHaveBeenCalledTimes(2);
  });

  it('initialSpanId selects that span after load and reports it', async () => {
    const onSpanChange = vi.fn();
    tree();
    render(TraceView, { traceId: 't1', projectId: 'p1', embedded: true, initialSpanId: 'kid', onSpanChange });
    await waitFor(() => expect(onSpanChange).toHaveBeenCalledWith('kid'));
    expect(await screen.findByLabelText('Span details')).toBeInTheDocument();
  });

  it('an unknown initialSpanId selects nothing', async () => {
    const onSpanChange = vi.fn();
    tree();
    render(TraceView, { traceId: 't1', projectId: 'p1', embedded: true, initialSpanId: 'nope', onSpanChange });
    await screen.findAllByText('checkout');
    expect(screen.queryByLabelText('Span details')).toBeNull();
    expect(onSpanChange).not.toHaveBeenCalledWith('nope');
  });

  it('the standalone view ignores initialSpanId', async () => {
    tree();
    render(TraceView, { traceId: 't1', projectId: 'p1', initialSpanId: 'kid' });
    await screen.findAllByText('checkout');
    expect(screen.queryByLabelText('Span details')).toBeNull();
  });

  describe('shortcuts', () => {
    const tracesShortcuts = () => get(shortcutsStore.shortcuts).filter((s) => s.scope === 'traces');

    beforeEach(() => shortcutsStore.install());
    afterEach(() => shortcutsStore.uninstall());

    it('registers no key the list page owns and leaves the active scope alone', async () => {
      shortcutsStore.setScope('traces');
      tree();
      const { unmount } = render(TraceView, { traceId: 't1', projectId: 'p1', embedded: true });
      await screen.findAllByText('checkout');
      const combos = tracesShortcuts().map((s) => s.combo);
      for (const owned of ['j', 'k', 'o', 'f', 'r', '/', 'e', 'shift+e']) expect(combos).not.toContain(owned);
      expect(combos).toEqual(expect.arrayContaining(['n', 'c', 'w', 's']));
      unmount();
      expect(tracesShortcuts()).toEqual([]);
    });

    it.each([false, true])('leaves Enter and Space to the focused control (embedded: %s)', async (embedded) => {
      tree();
      render(TraceView, { traceId: 't1', projectId: 'p1', embedded });
      await screen.findAllByText('checkout');
      expect(tracesShortcuts().map((s) => s.combo).filter((c) => /^(enter|space)$/.test(c))).toEqual([]);
      const button = document.querySelector<HTMLElement>('button')!;
      for (const key of ['Enter', ' ']) {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        button.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
      }
    });

    it('the footer lists only the registered keys', async () => {
      tree();
      render(TraceView, { traceId: 't1', projectId: 'p1', embedded: true });
      await screen.findAllByText('checkout');
      const shown = [...screen.getByTestId('trace-footer').querySelectorAll('kbd')].map((k) => k.textContent?.trim());
      const registered = tracesShortcuts().map((s) => formatKey(s.combo));
      expect(shown.filter((k) => k !== '?').sort()).toEqual([...registered].sort());
    });

    it('acts only while focus is inside the embedded view', async () => {
      const root = makeSpan('root', 't1', 'checkout');
      const bad = {
        ...makeSpan('bad', 't1', 'charge'),
        parent_span_id: 'root',
        start_time: new Date(T0 + 200).toISOString(),
        end_time: new Date(T0 + 600).toISOString(),
        duration_ms: 400,
        status_code: 'ERROR',
      };
      api.getTrace.mockResolvedValueOnce(makeTrace('t1', 'checkout'));
      api.getTraceSpans.mockResolvedValueOnce({ spans: [root, bad], total: 2 });
      render(TraceView, { traceId: 't1', projectId: 'p1', embedded: true });
      await screen.findByTestId('waterfall-scroll');
      const next = tracesShortcuts().find((s) => s.combo === 'n')!;
      (document.activeElement as HTMLElement | null)?.blur();
      next.action();
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByLabelText('Span details')).toBeNull();
      const inside = screen.getByTestId('trace-view-embedded').querySelector<HTMLElement>('button')!;
      inside.focus();
      next.action();
      expect(await screen.findByLabelText('Span details')).toBeInTheDocument();
    });
  });
});

/** An auto-refresh tick: a tab that comes back into view refreshes at once. */
const autoTick = () => document.dispatchEvent(new Event('visibilitychange'));

describe('TraceView auto-refresh ticks', () => {
  beforeEach(() => localStorage.setItem('logtide:auto-refresh:trace-detail', '900000'));

  it('a tick that works clears an earlier error and applies the span of the link', async () => {
    at('?project=p1&span=s-t1');
    api.getTrace.mockRejectedValueOnce(new Error('boom'));
    api.getTraceSpans.mockResolvedValueOnce({ spans: [], total: 0 });
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await screen.findByText(/boom/);
    mockTrace('t1', 'checkout');
    autoTick();
    expect((await screen.findAllByText('checkout')).length).toBeGreaterThan(0);
    expect(screen.queryByText(/boom/)).toBeNull();
    expect(await screen.findByLabelText('Span details')).toBeInTheDocument();
  });

  it('a tick leaves a first load that is still running alone', async () => {
    const slow = deferred<any>();
    api.getTrace.mockReturnValueOnce(slow.promise);
    api.getTraceSpans.mockResolvedValue({ spans: [makeSpan('s1', 't1', 'checkout')], total: 1 });
    render(TraceView, { traceId: 't1', projectId: 'p1' });
    await waitFor(() => expect(api.getTrace).toHaveBeenCalledTimes(1));
    api.getTrace.mockRejectedValue(new Error('boom'));
    autoTick();
    slow.resolve(makeTrace('t1', 'checkout'));
    expect((await screen.findAllByText('checkout')).length).toBeGreaterThan(0);
  });

  it('is not loading forever without a project', async () => {
    render(TraceView, { traceId: 't1', projectId: '', embedded: true });
    expect(await screen.findByText('This trace is no longer available')).toBeInTheDocument();
    expect(api.getTrace).not.toHaveBeenCalled();
  });
});
