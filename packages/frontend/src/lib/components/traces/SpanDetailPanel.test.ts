import { describe, it, expect, vi, beforeEach } from 'vitest';

const { getSpanLogs, getSpanRank, warning } = vi.hoisted(() => ({
  getSpanLogs: vi.fn(),
  getSpanRank: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('$lib/api/traces', () => ({ tracesAPI: { getSpanLogs, getSpanRank } }));
vi.mock('$lib/stores/toast', () => ({ toastStore: { warning, info: vi.fn(), error: vi.fn(), success: vi.fn() } }));

import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';
import type { SpanRecord, TraceRecord } from '$lib/api/traces';
import SpanDetailPanel from './SpanDetailPanel.svelte';
import { createTraceViewState } from './trace-view-state.svelte';

const T0 = Date.parse('2026-10-22T10:00:00.000Z');

function span(id: string, parent: string | null, offsetMs: number, durMs: number, extra: Partial<SpanRecord> = {}): SpanRecord {
  return {
    span_id: id,
    trace_id: 't1',
    parent_span_id: parent,
    service_name: 'api',
    operation_name: 'GET /a',
    start_time: new Date(T0 + offsetMs).toISOString(),
    end_time: new Date(T0 + offsetMs + durMs).toISOString(),
    duration_ms: durMs,
    kind: 'SERVER',
    status_code: 'ERROR',
    status_message: null,
    attributes: { 'http.method': 'GET' },
    events: [
      {
        name: 'exception',
        time: new Date(T0 + offsetMs + 250).toISOString(),
        attributes: { 'exception.type': 'TypeError', 'exception.message': 'bad' },
      },
      { name: 'cache.miss', time: new Date(T0 + offsetMs + 40).toISOString(), attributes: { key: 'k1' } },
    ],
    links: null,
    resource_attributes: { 'service.version': '1.2' },
    scope_name: null,
    scope_version: null,
    ...extra,
  };
}

const trace: TraceRecord = {
  trace_id: 't1',
  service_name: 'api',
  root_service_name: 'api',
  root_operation_name: 'root',
  start_time: new Date(T0).toISOString(),
  end_time: new Date(T0 + 2000).toISOString(),
  duration_ms: 2000,
  span_count: 2,
  error: true,
};

const group = {
  errorGroupId: 'g1',
  status: 'open' as const,
  exceptionType: 'TypeError',
  exceptionMessage: 'bad',
  projectId: 'p1',
  logId: 'l1',
  spanId: null,
  occurredAt: '2026-10-22T10:00:00.500Z',
};

function setup(over: Partial<SpanRecord> = {}, extra: Record<string, unknown> = {}) {
  const root = span('r', null, 0, 2000, { operation_name: 'root', status_code: 'OK', events: null, links: null });
  const target = span('s1', 'r', 500, 1000, over);
  const spans = [root, target];
  const state = createTraceViewState({
    spans: () => spans,
    trace: () => trace,
    total: () => spans.length,
    projectId: () => 'p1',
  });
  const props = {
    state,
    span: target,
    trace,
    projectId: 'p1',
    errorGroups: [],
    onClose: vi.fn(),
    onFilterTraces: vi.fn(),
    ...extra,
  } as any;
  render(SpanDetailPanel, props);
  return { state, props };
}

async function openTab(name: RegExp | string) {
  const tab = screen.getByRole('tab', { name });
  await fireEvent.mouseDown(tab);
  await fireEvent.click(tab);
}

beforeEach(() => {
  getSpanLogs.mockReset();
  getSpanLogs.mockResolvedValue([]);
  getSpanRank.mockReset();
  getSpanRank.mockResolvedValue({ below: 0, equal: 0, total: 0 });
  warning.mockReset();
  try {
    localStorage.clear();
  } catch {
    // ignore
  }
});

describe('SpanDetailPanel header', () => {
  it('shows duration, self time and percent of the trace', () => {
    setup();
    const dur = screen.getByTestId('fact-duration');
    expect(dur.textContent).toContain('1s');
    expect(screen.getByTestId('fact-self').textContent).toContain('1s');
    expect(screen.getByTestId('fact-percent').textContent).toContain('50.0%');
  });

  it('names the operation, service and kind and the status', () => {
    setup();
    expect(screen.getByRole('heading', { name: 'GET /a' })).toBeInTheDocument();
    expect(screen.getByText(/api/)).toBeInTheDocument();
    expect(screen.getByText(/server/i)).toBeInTheDocument();
  });

  it('shows the exact rank among the same operation', async () => {
    getSpanRank.mockResolvedValue({ below: 1100, equal: 20, total: 1240 });
    setup();
    await waitFor(() => expect(screen.getByTestId('fact-rank').textContent).toContain('p89 of 1,240 in the last hour'));
    expect(getSpanRank).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'p1', service: 'api', operation: 'GET /a', durationMs: 1000 }),
    );
  });

  it('marks a slow rank with the warning tone', async () => {
    getSpanRank.mockResolvedValue({ below: 1200, equal: 10, total: 1240 });
    setup();
    await waitFor(() => expect(screen.getByTestId('fact-rank')).toBeInTheDocument());
    expect(screen.getByTestId('fact-rank').querySelector('b')!.className).toContain('text-warning-text');
  });

  it('shows no rank for 9 samples', async () => {
    getSpanRank.mockResolvedValue({ below: 3, equal: 1, total: 9 });
    setup();
    await waitFor(() => expect(getSpanRank).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('fact-rank')).toBeNull();
  });

  it('shows no rank when the request fails', async () => {
    getSpanRank.mockRejectedValue(new Error('boom'));
    setup();
    await waitFor(() => expect(getSpanRank).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('fact-rank')).toBeNull();
  });

  it('uses the rank helper of the page when given one', () => {
    const rankFor = vi.fn(() => ({ text: 'p50 of 20 in the last hour', slow: false }));
    setup({}, { ranks: { rankFor } });
    expect(screen.getByTestId('fact-rank').textContent).toContain('p50 of 20');
    expect(rankFor).toHaveBeenCalledWith('api', 'GET /a', 1000);
    expect(getSpanRank).not.toHaveBeenCalled();
  });

  it('close button calls onClose and so does Escape', async () => {
    const { props } = setup();
    await fireEvent.click(screen.getByRole('button', { name: 'Close span panel' }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
    await fireEvent.keyDown(window, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });

  it('Escape typed in an input does not close the panel', async () => {
    const { props } = setup();
    const input = document.createElement('input');
    document.body.appendChild(input);
    await fireEvent.keyDown(input, { key: 'Escape' });
    expect(props.onClose).not.toHaveBeenCalled();
    input.remove();
  });

  it('Escape inside an open listbox, menu or dialog does not close the panel', async () => {
    const { props } = setup();
    for (const role of ['listbox', 'menu', 'dialog']) {
      const pop = document.createElement('div');
      pop.setAttribute('role', role);
      const btn = document.createElement('button');
      pop.appendChild(btn);
      document.body.appendChild(pop);
      btn.focus();
      await fireEvent.keyDown(btn, { key: 'Escape' });
      pop.remove();
    }
    expect(props.onClose).not.toHaveBeenCalled();
  });
});

describe('SpanDetailPanel tabs', () => {
  it('has Details, Events, Links and Logs with counts', () => {
    setup({ links: [{ trace_id: 't2', span_id: 'x' }] });
    expect(screen.getByRole('tab', { name: 'Details' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Events\s*2$/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Links\s*1$/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Logs' })).toBeInTheDocument();
  });

  it('leaves the count off a tab that has nothing', () => {
    setup({ events: null, links: null });
    expect(screen.getByRole('tab', { name: 'Events' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Links' })).toBeInTheDocument();
  });

  it('does not fetch span logs until the Logs tab is opened', async () => {
    setup();
    expect(getSpanLogs).not.toHaveBeenCalled();
    await openTab('Logs');
    await waitFor(() => expect(getSpanLogs).toHaveBeenCalledTimes(1));
  });

  it('shows the exception with its stack data in Events and the offset from span start', async () => {
    setup();
    await openTab(/^Events/);
    expect(await screen.findAllByText('TypeError')).not.toHaveLength(0);
    expect(screen.getByText('+250ms from span start')).toBeInTheDocument();
    expect(screen.getByText('+40ms from span start')).toBeInTheDocument();
    expect(screen.getByText('cache.miss')).toBeInTheDocument();
  });
});

describe('SpanDetailPanel details', () => {
  it('renders attributes and resource through KeyValueTable and forwards onFilter', async () => {
    const { props } = setup();
    await fireEvent.click(await screen.findByRole('button', { name: 'Filter by http.method' }));
    expect(props.onFilterTraces).toHaveBeenCalledWith('http.method', 'GET', false);
    expect(screen.getByRole('button', { name: 'Exclude service.version' })).toBeInTheDocument();
  });

  it('shows the exception callout with the error group link', () => {
    setup({}, { errorGroups: [group] });
    expect(screen.getByTestId('exception-callout').textContent).toContain('TypeError');
    const link = screen.getByRole('link', { name: 'Open error group' });
    expect(link.getAttribute('href')).toBe('/dashboard/errors/g1?project=p1');
  });

  it('hides the error group link when none matches', () => {
    setup({ status_code: 'OK', events: [] }, { errorGroups: [group, { ...group, errorGroupId: 'g2' }] });
    expect(screen.queryByRole('link', { name: 'Open error group' })).toBeNull();
    expect(screen.queryByTestId('exception-callout')).toBeNull();
  });

  it('shows the instrumentation scope with name and version', () => {
    setup({ scope_name: 'opentelemetry-instrumentation-pg', scope_version: '0.51.0' });
    const block = screen.getByLabelText('Instrumentation scope');
    expect(block.textContent).toContain('opentelemetry-instrumentation-pg');
    expect(block.textContent).toContain('0.51.0');
  });

  it('has no scope block without a scope name', () => {
    setup();
    expect(screen.queryByLabelText('Instrumentation scope')).toBeNull();
  });

  it('shows the Gen AI block for gen_ai attributes', () => {
    setup({ attributes: { 'gen_ai.request.model': 'gpt-4o', 'gen_ai.usage.input_tokens': 1200 } });
    const block = screen.getByLabelText('Gen AI');
    expect(block.textContent).toContain('Request model');
    expect(block.textContent).toContain('gpt-4o');
    expect(block.textContent).toContain('1,200');
  });

  it('has no Gen AI block for a plain span', () => {
    setup();
    expect(screen.queryByLabelText('Gen AI')).toBeNull();
  });

  it('span logs link uses span: and the trace window', () => {
    setup();
    const href = screen.getByRole('link', { name: 'View span logs' }).getAttribute('href') ?? '';
    const url = new URL(href, 'http://x');
    expect(url.pathname).toBe('/dashboard/logs');
    expect(url.searchParams.get('q')).toBe('span:s1');
    expect(url.searchParams.get('project')).toBe('p1');
    expect(url.searchParams.get('from')).toBe('2026-10-22T09:55:00.000Z');
    expect(url.searchParams.get('to')).toBe('2026-10-22T10:05:02.000Z');
  });
});

describe('SpanDetailPanel pins', () => {
  it('the pin button toggles the key on the state', async () => {
    const { state } = setup();
    await fireEvent.click(screen.getByRole('button', { name: 'Pin http.method' }));
    expect(state.pinned).toEqual(['http.method']);
    expect(await screen.findByRole('button', { name: 'Unpin http.method' })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Unpin http.method' }));
    expect(state.pinned).toEqual([]);
  });

  it('a fourth pin shows the cap toast and pins nothing', async () => {
    const { state } = setup({ attributes: { a: 1, b: 2, c: 3, d: 4 } });
    for (const key of ['a', 'b', 'c']) await fireEvent.click(screen.getByRole('button', { name: `Pin ${key}` }));
    expect(warning).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: 'Pin d' }));
    expect(warning).toHaveBeenCalledWith('You can pin up to 3 attributes');
    expect(state.pinned).toEqual(['a', 'b', 'c']);
  });
});

describe('SpanDetailPanel links', () => {
  it('a link inside this trace selects that span', async () => {
    const { state } = setup({ links: [{ trace_id: 't1', span_id: 'r' }] });
    await openTab(/^Links/);
    await fireEvent.click(await screen.findByRole('button', { name: 'Go to span r' }));
    expect(state.selectedSpanId).toBe('r');
  });

  it('a link to another trace carries the span in the url', async () => {
    setup({ links: [{ trace_id: 't2', span_id: 'sp2' }] });
    await openTab(/^Links/);
    const href = (await screen.findByRole('link', { name: 'Open trace t2' })).getAttribute('href') ?? '';
    expect(href).toContain('span=sp2');
  });
});

describe('SpanDetailPanel conversation', () => {
  const messages = (n: number) =>
    JSON.stringify(
      Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', parts: [{ type: 'text', content: `message ${i}` }] })),
    );

  it('has no tab for a span without messages', () => {
    setup();
    expect(screen.queryByRole('tab', { name: /Conversation/ })).toBeNull();
  });

  it('opens on the messages of a chat span, with the raw attributes one tab away', async () => {
    setup({
      attributes: {
        'gen_ai.input.messages': messages(1),
        'gen_ai.output.messages': '[{"role":"assistant","parts":[{"type":"text","content":"<b>hello</b>"}]}]',
      },
    });
    expect(screen.getByRole('tab', { name: /Conversation/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('message 0')).toBeInTheDocument();
    expect(screen.getByText('<b>hello</b>')).toBeInTheDocument();
    await openTab(/Details/);
    expect(screen.getByText('Span attributes')).toBeInTheDocument();
  });

  it('starts a long chat from its recent messages', async () => {
    setup({ attributes: { 'gen_ai.input.messages': messages(30) } });
    expect(screen.queryByText('message 0')).toBeNull();
    expect(screen.getByText('message 29')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Show 18 earlier messages' }));
    expect(screen.getByText('message 0')).toBeInTheDocument();
  });

  it('cuts a long message and opens it on request', async () => {
    const text = 'x'.repeat(2000);
    setup({
      attributes: { 'gen_ai.input.messages': JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: text }] }]) },
    });
    expect(screen.queryByText(text)).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Show all 2,000 characters' }));
    expect(screen.getByText(text)).toBeInTheDocument();
  });
});

describe('SpanDetailPanel markdown messages', () => {
  it('renders assistant and user text as markdown and keeps the character cut working', async () => {
    const long = `**start** ${'y'.repeat(2000)}`;
    setup({
      attributes: {
        'gen_ai.input.messages': JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: long }] }]),
        'gen_ai.output.messages': '[{"role":"assistant","parts":[{"type":"text","content":"it is **fine**"}]}]',
      },
    });
    expect(document.querySelector('[data-role="assistant"] strong')?.textContent).toBe('fine');
    expect(document.querySelector('[data-role="user"] strong')?.textContent).toBe('start');
    await fireEvent.click(screen.getByRole('button', { name: /Show all 2,010 characters/ }));
    expect(document.querySelector('[data-role="user"]')?.textContent).toContain('y'.repeat(2000));
  });
});

describe('SpanDetailPanel raw span', () => {
  it('shows the whole span as the API sent it', async () => {
    setup({ attributes: { 'http.route': '/a' } });
    await openTab('Raw');
    const raw = JSON.parse(screen.getByLabelText('Span as JSON').textContent!);
    expect(raw.attributes).toEqual({ 'http.route': '/a' });
    expect(raw.trace_id).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download as .json' })).toBeInTheDocument();
  });
});
