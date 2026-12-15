import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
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
    getOperations: vi.fn(),
  },
}));

import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';
import { tracesAPI } from '$lib/api/traces';
import { goto } from '$app/navigation';
import TracePeekSheet from './TracePeekSheet.svelte';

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

function mockTrace(id: string, op: string) {
  api.getTrace.mockResolvedValueOnce(makeTrace(id, op));
  api.getTraceSpans.mockResolvedValueOnce({ spans: [makeSpan(`s-${id}`, id, op)], total: 1 });
}

function props(over: Record<string, unknown> = {}) {
  return {
    traceId: 'trace-aaaa-1111' as string | null,
    projectId: 'p1',
    onClose: vi.fn(),
    onOpenFull: vi.fn(),
    onStep: vi.fn(),
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  api.getTrace.mockReset();
  api.getTraceSpans.mockReset();
  api.getErrorGroupsByTrace.mockReset();
  api.getErrorGroupsByTrace.mockResolvedValue([]);
  api.getOperations.mockReset();
  api.getOperations.mockResolvedValue([]);
});

const escape = () => fireEvent.keyDown(document.body, { key: 'Escape' });

describe('TracePeekSheet', () => {
  it('is 72 percent wide, shows the short id and embeds the trace', async () => {
    mockTrace('trace-aaaa-1111', 'checkout');
    render(TracePeekSheet, props());
    const sheet = await screen.findByTestId('trace-peek-sheet');
    expect(sheet.getAttribute('style')).toContain('72vw');
    expect(screen.getByText('trace-aa')).toBeInTheDocument();
    expect((await screen.findAllByText('checkout')).length).toBeGreaterThan(0);
    expect(screen.queryByLabelText('Breadcrumb')).toBeNull();
  });

  it('renders nothing for a null trace id', () => {
    render(TracePeekSheet, props({ traceId: null }));
    expect(screen.queryByTestId('trace-peek-sheet')).toBeNull();
    expect(api.getTrace).not.toHaveBeenCalled();
  });

  it('Open full page calls onOpenFull and the close button calls onClose', async () => {
    mockTrace('trace-aaaa-1111', 'checkout');
    const p = props();
    render(TracePeekSheet, p);
    await screen.findAllByText('checkout');
    await fireEvent.click(screen.getByRole('button', { name: 'Open full page' }));
    expect(p.onOpenFull).toHaveBeenCalledTimes(1);
    await fireEvent.click(screen.getByRole('button', { name: 'Close trace peek' }));
    expect(p.onClose).toHaveBeenCalledTimes(1);
  });

  it('Escape with a span panel open closes only the panel, the next Escape closes the sheet', async () => {
    mockTrace('trace-aaaa-1111', 'checkout');
    const p = props();
    render(TracePeekSheet, p);
    await screen.findAllByText('checkout');
    await fireEvent.click(document.querySelector('[data-span-row]') as HTMLElement);
    expect(await screen.findByLabelText('Span details')).toBeInTheDocument();
    await escape();
    await waitFor(() => expect(screen.queryByLabelText('Span details')).toBeNull());
    expect(p.onClose).not.toHaveBeenCalled();
    await escape();
    expect(p.onClose).toHaveBeenCalledTimes(1);
  });

  it('a plain Escape closes the sheet once', async () => {
    mockTrace('trace-aaaa-1111', 'checkout');
    const p = props();
    render(TracePeekSheet, p);
    await screen.findAllByText('checkout');
    await escape();
    expect(p.onClose).toHaveBeenCalledTimes(1);
  });

  it('Escape while a select popup has focus does not close the sheet', async () => {
    mockTrace('trace-aaaa-1111', 'checkout');
    const p = props();
    render(TracePeekSheet, p);
    await screen.findAllByText('checkout');
    const popup = document.createElement('div');
    popup.setAttribute('role', 'listbox');
    const option = document.createElement('div');
    option.setAttribute('role', 'option');
    option.tabIndex = 0;
    popup.appendChild(option);
    document.body.appendChild(popup);
    option.focus();
    await escape();
    expect(p.onClose).not.toHaveBeenCalled();
    popup.remove();
  });

  it('Escape in a text field of the sheet does not close it', async () => {
    mockTrace('trace-aaaa-1111', 'checkout');
    const p = props();
    render(TracePeekSheet, p);
    await screen.findAllByText('checkout');
    const input = document.querySelector<HTMLInputElement>('[data-trace-search]')!;
    input.focus();
    await fireEvent.keyDown(input, { key: 'Escape' });
    expect(p.onClose).not.toHaveBeenCalled();
  });

  it('loads the new trace when the trace id changes', async () => {
    mockTrace('trace-aaaa-1111', 'first-op');
    const { rerender } = render(TracePeekSheet, props());
    expect((await screen.findAllByText('first-op')).length).toBeGreaterThan(0);
    mockTrace('trace-bbbb-2222', 'second-op');
    await rerender(props({ traceId: 'trace-bbbb-2222' }));
    expect((await screen.findAllByText('second-op')).length).toBeGreaterThan(0);
    expect(api.getTrace).toHaveBeenLastCalledWith('trace-bbbb-2222', 'p1');
  });

  it('a deleted trace shows the inline message and the header hints still step', async () => {
    api.getTrace.mockRejectedValueOnce(new Error('Not Found'));
    api.getTraceSpans.mockRejectedValueOnce(new Error('Not Found'));
    const p = props();
    render(TracePeekSheet, p);
    expect(await screen.findByText('This trace is no longer available')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Next trace' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Previous trace' }));
    expect(p.onStep).toHaveBeenNthCalledWith(1, 1);
    expect(p.onStep).toHaveBeenNthCalledWith(2, -1);
    expect(goto).not.toHaveBeenCalled();
  });
});
