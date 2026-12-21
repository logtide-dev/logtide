import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';
import type { SpanRecord, TraceRecord } from '$lib/api/traces';

const getSpanRank = vi.hoisted(() => vi.fn());
const getTraces = vi.hoisted(() => vi.fn());
const goto = vi.hoisted(() => vi.fn());
vi.mock('$lib/api/traces', () => ({ tracesAPI: { getSpanRank, getTraces } }));
vi.mock('$app/navigation', () => ({ goto }));

import TraceHeader from './TraceHeader.svelte';
import { createTraceViewState } from './trace-view-state.svelte';

const T0 = Date.parse('2026-10-22T10:00:00.000Z');

function span(id: string, parent: string | null, offsetMs: number, durMs: number, extra: Partial<SpanRecord> = {}): SpanRecord {
  return {
    span_id: id,
    trace_id: 't1',
    parent_span_id: parent,
    service_name: 'api',
    operation_name: `op-${id}`,
    start_time: new Date(T0 + offsetMs).toISOString(),
    end_time: new Date(T0 + offsetMs + durMs).toISOString(),
    duration_ms: durMs,
    kind: 'SERVER',
    status_code: 'OK',
    status_message: null,
    attributes: null,
    events: null,
    links: null,
    resource_attributes: null,
    scope_name: null,
    scope_version: null,
    ...extra,
  };
}

const trace: TraceRecord = {
  trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
  service_name: 'api',
  root_service_name: 'api',
  root_operation_name: 'POST /api/checkout',
  start_time: new Date(T0).toISOString(),
  end_time: new Date(T0 + 842).toISOString(),
  duration_ms: 842,
  span_count: 3,
  error: true,
};

function setup(spans: SpanRecord[], total = spans.length, extra: Record<string, unknown> = {}) {
  const state = createTraceViewState({
    spans: () => spans,
    trace: () => trace,
    total: () => total,
    projectId: () => 'p1',
  });
  render(TraceHeader, {
    state,
    trace,
    projectId: 'p1',
    listHref: '/dashboard/traces?project=p1',
    shareLink: 'https://example.test/t',
    logsHref: '/dashboard/logs?x=1',
    ...extra,
  });
  return state;
}

const fixture = () => [
  span('a', null, 0, 842, {
    operation_name: 'POST /api/checkout',
    status_code: 'ERROR',
    attributes: { 'http.request.method': 'POST', 'http.response.status_code': 500 },
  }),
  span('b', 'a', 10, 200, { service_name: 'db', operation_name: 'INSERT orders', status_code: 'ERROR' }),
  span('c', 'a', 300, 100, { service_name: 'cart' }),
];

beforeEach(() => {
  localStorage.clear();
  getSpanRank.mockReset();
  getSpanRank.mockResolvedValue({ below: 0, equal: 0, total: 0 });
  getTraces.mockReset();
  getTraces.mockResolvedValue({ traces: [{ ...trace, trace_id: 'other-trace' }], total: 1 });
  goto.mockReset();
});

describe('TraceHeader', () => {
  it('has a back button that links to the list with an accessible name', () => {
    setup(fixture());
    const back = screen.getByRole('link', { name: 'Back to traces' });
    expect(back).toHaveAttribute('href', '/dashboard/traces?project=p1');
    expect(back.querySelector('svg')).not.toBeNull();
  });

  it('points the back button at the list of the project when nothing else is remembered', () => {
    const state = createTraceViewState({
      spans: () => fixture(),
      trace: () => trace,
      total: () => 3,
      projectId: () => 'p9',
    });
    render(TraceHeader, {
      state,
      trace,
      projectId: 'p9',
      listHref: '/dashboard/traces?project=p9',
      shareLink: 'https://example.test/t',
      logsHref: '/dashboard/logs',
    });
    const url = new URL(screen.getByRole('link', { name: 'Back to traces' }).getAttribute('href')!, 'http://x');
    expect(url.pathname).toBe('/dashboard/traces');
    expect(url.searchParams.get('project')).toBe('p9');
  });

  it('renders the facts, title, links and actions from the fixture', () => {
    setup(fixture());
    expect(screen.getByRole('link', { name: 'Traces' })).toHaveAttribute('href', '/dashboard/traces?project=p1');
    expect(screen.getByText('POST /api/checkout')).toBeInTheDocument();
    expect(screen.getByText('POST')).toBeInTheDocument();
    expect(screen.getByText('500')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /View logs/ })).toHaveAttribute('href', '/dashboard/logs?x=1');
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument();
    const fact = (label: string) => screen.getByText(label).parentElement!;
    expect(fact('Duration')).toHaveTextContent('842ms');
    expect(fact('Spans')).toHaveTextContent('3');
    expect(fact('Services')).toHaveTextContent('3');
    expect(fact('Errors')).toHaveTextContent('2');
    expect(fact('Started')).toBeInTheDocument();
  });

  it('shows the exact rank of the root after the API resolves', async () => {
    getSpanRank.mockResolvedValue({ below: 1100, equal: 20, total: 1240 });
    setup(fixture());
    expect(screen.queryByText('vs same operation')).toBeNull();
    expect(await screen.findByText('p89 of 1,240 in the last hour')).toBeInTheDocument();
    expect(screen.getByText('vs same operation')).toBeInTheDocument();
    expect(getSpanRank).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'p1', service: 'api', operation: 'POST /api/checkout', durationMs: 842 }),
    );
  });

  it('uses a warning tone from p95', async () => {
    getSpanRank.mockResolvedValue({ below: 1200, equal: 10, total: 1240 });
    setup(fixture());
    const text = await screen.findByText(/^p97 of 1,240/);
    expect(text.className).toContain('text-warning-text');
  });

  it('uses the rank helper of the page when given one', () => {
    const rankFor = vi.fn(() => ({ text: 'p50 of 20 in the last hour', slow: false }));
    setup(fixture(), 3, { ranks: { rankFor } });
    expect(screen.getByText('p50 of 20 in the last hour')).toBeInTheDocument();
    expect(rankFor).toHaveBeenCalledWith('api', 'POST /api/checkout', 842);
    expect(getSpanRank).not.toHaveBeenCalled();
  });

  it('counts the loaded spans unless the trace is truncated', () => {
    // The summary says 5 (two dropped by masking, say): the fact shows the 3 rows that are there.
    setup(fixture(), 5);
    expect(screen.getByText('Spans').parentElement!).toHaveTextContent('3');
  });

  it('shows no rank row for 9 samples', async () => {
    getSpanRank.mockResolvedValue({ below: 3, equal: 1, total: 9 });
    setup(fixture());
    await waitFor(() => expect(getSpanRank).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('vs same operation')).toBeNull();
  });

  it('shows no rank row when the request fails', async () => {
    getSpanRank.mockRejectedValue(new Error('boom'));
    setup(fixture());
    await waitFor(() => expect(getSpanRank).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('vs same operation')).toBeNull();
  });

  it('shows the truncated notice with both numbers and hides the missing-parent notice', () => {
    const spans = fixture();
    spans.push(span('orphan', 'gone', 5, 5));
    const many = Array.from({ length: 10000 - spans.length },(_, i) => span(`s${i}`, 'a', 1, 1));
    setup([...spans, ...many], 23456);
    expect(screen.getByText('Spans').parentElement!).toHaveTextContent('23,456');
    expect(
      screen.getByText(
        'Showing the first 10,000 of 23,456 spans. Critical path, self time, the service strip and stats cover the loaded spans only.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByText('Some spans refer to a parent that is not in this trace.')).toBeNull();
  });

  it('shows the missing-parent notice when not truncated', () => {
    setup([...fixture(), span('orphan', 'gone', 5, 5)]);
    expect(screen.getByText('Some spans refer to a parent that is not in this trace.')).toBeInTheDocument();
    expect(screen.queryByText(/Showing the first/)).toBeNull();
  });

  it('shows no notice for a clean trace', () => {
    setup(fixture());
    expect(screen.queryByText(/Showing the first/)).toBeNull();
    expect(screen.queryByText(/refer to a parent/)).toBeNull();
  });
});

describe('TraceHeader compare', () => {
  it('has a Compare button that opens the dialog', async () => {
    setup(fixture());
    expect(screen.queryByRole('dialog')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(getTraces).toHaveBeenCalledTimes(1));
    expect(getTraces.mock.calls[0][0]).toMatchObject({ projectId: 'p1', operationExact: 'POST /api/checkout' });
  });

  it('goes to the compare page with the trace as A and the choice as B', async () => {
    setup(fixture());
    await fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    const candidate = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-compare-candidate] button');
      expect(el).not.toBeNull();
      return el!;
    });
    await fireEvent.click(candidate);
    expect(goto).toHaveBeenCalledWith(
      '/dashboard/traces/compare?a=4bf92f3577b34da6a3ce929d0e0e4736&b=other-trace&project=p1',
    );
  });

  it('keeps the Compare button inside the peek sheet too', () => {
    setup(fixture(), 3, { embedded: true });
    expect(screen.getByRole('button', { name: 'Compare' })).toBeInTheDocument();
  });
});

describe('TraceHeader create alert', () => {
  it('EP03: seeds the root service and operation, after Compare', async () => {
    const onCreateAlert = vi.fn();
    setup(fixture(), 3, { onCreateAlert });
    const buttons = screen.getAllByRole('button').map((b) => b.textContent?.trim());
    expect(buttons.indexOf('Create alert')).toBe(buttons.indexOf('Compare') + 1);
    await fireEvent.click(screen.getByRole('button', { name: 'Create alert' }));
    expect(onCreateAlert).toHaveBeenCalledWith({
      projectId: 'p1',
      config: { measure: 'p95Ms', filters: { service: ['api'], operation: 'POST /api/checkout' }, groupBy: [] },
      current: null,
      notes: [expect.stringMatching(/not this single trace/)],
    });
  });

  it('is in the peek sheet too', () => {
    setup(fixture(), 3, { onCreateAlert: vi.fn(), embedded: true });
    expect(screen.getByRole('button', { name: 'Create alert' })).toBeInTheDocument();
  });

  it('EP04: is disabled with a reason without a project', async () => {
    const onCreateAlert = vi.fn();
    setup(fixture(), 3, { onCreateAlert, projectId: '' });
    const button = screen.getByRole('button', { name: 'Create alert' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'Alerts watch one project at a time');
    await fireEvent.click(button);
    expect(onCreateAlert).not.toHaveBeenCalled();
  });

  it('has no button when the page does not offer alerts', () => {
    setup(fixture());
    expect(screen.queryByRole('button', { name: 'Create alert' })).toBeNull();
  });
});

describe('TraceHeader rank (M2)', () => {
  it('ranks the root span duration, the one the span panel ranks, not the trace duration', async () => {
    // The trace lasts 842 ms because a child outlives the root, which itself took 300 ms.
    setup([
      span('a', null, 0, 300, { operation_name: 'POST /api/checkout' }),
      span('b', 'a', 100, 742, { service_name: 'db', operation_name: 'late write' }),
    ]);
    await waitFor(() => expect(getSpanRank).toHaveBeenCalled());
    expect(getSpanRank.mock.calls[0][0]).toMatchObject({ operation: 'POST /api/checkout', durationMs: 300 });
  });

  it('shows the duration from skew-adjusted times and a hint when a client clock is off', () => {
    const skewedTrace = { ...trace, duration_ms: 300_040 };
    const spans = [
      span('web', null, -300_000, 50, { service_name: 'browser', operation_name: 'click' }),
      span('api', 'web', 0, 40, { service_name: 'api', operation_name: 'POST /pay' }),
    ];
    const state = createTraceViewState({
      spans: () => spans,
      trace: () => skewedTrace,
      total: () => 2,
      projectId: () => 'p1',
    });
    render(TraceHeader, {
      state,
      trace: skewedTrace,
      projectId: 'p1',
      listHref: '/dashboard/traces',
      shareLink: 'https://example.test/t',
      logsHref: '/dashboard/logs',
    });
    expect(screen.getByTestId('skew-hint')).toHaveTextContent('clock skew adjusted');
    expect(state.traceDuration).toBe(50);
    expect(screen.queryByText(/5\.0 min|300\.0 s|300,0/)).toBeNull();
  });

  it('shows no hint for a consistent trace', () => {
    setup(fixture());
    expect(screen.queryByTestId('skew-hint')).toBeNull();
  });
});
