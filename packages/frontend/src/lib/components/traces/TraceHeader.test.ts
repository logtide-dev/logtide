import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';
import type { SpanRecord, TraceRecord } from '$lib/api/traces';

const getOperations = vi.hoisted(() => vi.fn());
vi.mock('$lib/api/traces', () => ({ tracesAPI: { getOperations } }));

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
  getOperations.mockReset();
  getOperations.mockResolvedValue([]);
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

  it('shows the bucket after the API resolves', async () => {
    getOperations.mockResolvedValue([
      { service: 'api', operation: 'POST /api/checkout', count: 50, p50Ms: 10, p95Ms: 100, p99Ms: 500 },
    ]);
    setup(fixture());
    expect(screen.queryByText('very slow')).toBeNull();
    expect(await screen.findByText('very slow')).toBeInTheDocument();
    expect(screen.getByText('vs same operation')).toBeInTheDocument();
  });

  it('uses the bucket helper of the page when given one', () => {
    const bucketFor = vi.fn(() => 'slow');
    setup(fixture(), 3, { buckets: { bucketFor } });
    expect(screen.getByText('slow')).toBeInTheDocument();
    expect(bucketFor).toHaveBeenCalledWith('api', 'POST /api/checkout', 842);
    expect(getOperations).not.toHaveBeenCalled();
  });

  it('counts the loaded spans unless the trace is truncated', () => {
    // The summary says 5 (two dropped by masking, say): the fact shows the 3 rows that are there.
    setup(fixture(), 5);
    expect(screen.getByText('Spans').parentElement!).toHaveTextContent('3');
  });

  it('shows no bucket when the API returns no rows', async () => {
    setup(fixture());
    await waitFor(() => expect(getOperations).toHaveBeenCalled());
    await Promise.resolve();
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
