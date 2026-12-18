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
    getSpanRank: vi.fn(),
  },
}));

import { render, screen, waitFor, fireEvent, within } from '@testing-library/svelte';
import { tracesAPI } from '$lib/api/traces';
import { goto } from '$app/navigation';
import TracePeekSheet from './TracePeekSheet.svelte';
import Harness from './TracePeekSheet.harness.svelte';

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

/** Answers by id: a rerender re-proxies the props and may load the same trace again. */
function mockAll() {
  const ops: Record<string, string> = { 'trace-aaaa-1111': 'checkout', 'trace-bbbb-2222': 'refund' };
  api.getTrace.mockImplementation(async (id: string) => makeTrace(id, ops[id]));
  api.getTraceSpans.mockImplementation(async (id: string) => ({ spans: [makeSpan(`s-${id}`, id, ops[id])], total: 1 }));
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
  api.getSpanRank.mockReset();
  api.getSpanRank.mockResolvedValue({ below: 0, equal: 0, total: 0 });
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

  it('spanId selects that span once the trace has loaded', async () => {
    api.getTrace.mockResolvedValueOnce(makeTrace('trace-aaaa-1111', 'checkout'));
    api.getTraceSpans.mockResolvedValueOnce({
      spans: [
        makeSpan('s-root', 'trace-aaaa-1111', 'checkout'),
        { ...makeSpan('s-kid', 'trace-aaaa-1111', 'charge'), parent_span_id: 's-root' },
      ],
      total: 2,
    });
    render(TracePeekSheet, props({ spanId: 's-kid' }));
    const panel = await screen.findByLabelText('Span details');
    expect(within(panel).getAllByText('charge').length).toBeGreaterThan(0);
  });

  it('M1: stepping to another span of the trace, and closing, load the trace only once', async () => {
    const spans = [
      makeSpan('s-root', 'trace-aaaa-1111', 'checkout'),
      { ...makeSpan('s-kid', 'trace-aaaa-1111', 'charge'), parent_span_id: 's-root' },
    ];
    api.getTrace.mockResolvedValue(makeTrace('trace-aaaa-1111', 'checkout'));
    api.getTraceSpans.mockResolvedValue({ spans, total: 2 });
    render(Harness);
    await screen.findByLabelText('Span details');
    expect(api.getTrace).toHaveBeenCalledTimes(1);
    await fireEvent.click(screen.getByRole('button', { name: 'step to kid' }));
    await waitFor(() => expect(within(screen.getByLabelText('Span details')).getAllByText('charge').length).toBeGreaterThan(0));
    await fireEvent.click(screen.getByRole('button', { name: 'close' }));
    await new Promise((r) => setTimeout(r, 40));
    expect(api.getTrace).toHaveBeenCalledTimes(1);
  });

  it('an unknown spanId leaves the span panel closed', async () => {
    mockTrace('trace-aaaa-1111', 'checkout');
    render(TracePeekSheet, props({ spanId: 'missing' }));
    await screen.findAllByText('checkout');
    expect(screen.queryByLabelText('Span details')).toBeNull();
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

  it('moves focus into the sheet on open and gives it back to the opener when it closes', async () => {
    const opener = document.createElement('button');
    opener.textContent = 'row';
    document.body.appendChild(opener);
    opener.focus();
    const p = props({ traceId: null });
    const { rerender } = render(TracePeekSheet, p);
    mockTrace('trace-aaaa-1111', 'checkout');
    await rerender({ ...p, traceId: 'trace-aaaa-1111' });
    const sheet = await screen.findByTestId('trace-peek-sheet');
    await waitFor(() => expect(sheet.contains(document.activeElement)).toBe(true));
    // Escape fired from inside the sheet, not from the body.
    await fireEvent.keyDown(screen.getByRole('button', { name: 'Open full page' }), { key: 'Escape' });
    expect(p.onClose).toHaveBeenCalledTimes(1);
    await rerender({ ...p, traceId: null });
    await waitFor(() => expect(document.activeElement).toBe(opener));
    opener.remove();
  });

  it('keeps the focus inside the sheet when J or K swaps the trace', async () => {
    mockAll();
    const p = props();
    const { rerender } = render(TracePeekSheet, p);
    await screen.findAllByText('checkout');
    const sheet = screen.getByTestId('trace-peek-sheet');
    // The embedded view is what the swap remounts, so the focus has to start inside it.
    document.querySelector<HTMLInputElement>('[data-trace-search]')!.focus();
    expect(sheet.contains(document.activeElement)).toBe(true);
    await rerender({ ...p, traceId: 'trace-bbbb-2222' });
    await screen.findAllByText('refund');
    await waitFor(() => expect(sheet.contains(document.activeElement)).toBe(true));
    expect(document.activeElement).not.toBe(document.body);
  });

  it('does not pull the focus into the sheet on a step when it was outside', async () => {
    mockAll();
    const p = props();
    const { rerender } = render(TracePeekSheet, p);
    await screen.findAllByText('checkout');
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    await rerender({ ...p, traceId: 'trace-bbbb-2222' });
    await screen.findAllByText('refund');
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it('gives the focus back to the row of the last trace viewed, not to the opener', async () => {
    const opener = document.createElement('button');
    const lastRow = document.createElement('div');
    lastRow.tabIndex = -1;
    document.body.append(opener, lastRow);
    opener.focus();
    const returnFocusTo = vi.fn((id: string) => (id === 'trace-bbbb-2222' ? lastRow : null));
    const p = props({ traceId: null, returnFocusTo });
    const { rerender } = render(TracePeekSheet, p);
    mockAll();
    await rerender({ ...p, traceId: 'trace-aaaa-1111' });
    await screen.findAllByText('checkout');
    await rerender({ ...p, traceId: 'trace-bbbb-2222' });
    await screen.findAllByText('refund');
    await rerender({ ...p, traceId: null });
    await waitFor(() => expect(document.activeElement).toBe(lastRow));
    expect(returnFocusTo).toHaveBeenCalledWith('trace-bbbb-2222');
    opener.remove();
    lastRow.remove();
  });

  it('falls back to the opener when that row is not on screen', async () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const p = props({ traceId: null, returnFocusTo: () => null });
    const { rerender } = render(TracePeekSheet, p);
    mockAll();
    await rerender({ ...p, traceId: 'trace-aaaa-1111' });
    await screen.findByTestId('trace-peek-sheet');
    await rerender({ ...p, traceId: null });
    await waitFor(() => expect(document.activeElement).toBe(opener));
    opener.remove();
  });

  it('does not restore focus to an opener that is gone', async () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const p = props({ traceId: null });
    const { rerender } = render(TracePeekSheet, p);
    mockTrace('trace-aaaa-1111', 'checkout');
    await rerender({ ...p, traceId: 'trace-aaaa-1111' });
    await screen.findByTestId('trace-peek-sheet');
    opener.remove();
    await rerender({ ...p, traceId: null });
    await waitFor(() => expect(screen.queryByTestId('trace-peek-sheet')).toBeNull());
    expect(document.activeElement).not.toBe(opener);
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
    // Answers by id: a rerender re-proxies the props and may reload the same trace once.
    const ops: Record<string, string> = { 'trace-aaaa-1111': 'first-op', 'trace-bbbb-2222': 'second-op' };
    api.getTrace.mockImplementation(async (id: string) => makeTrace(id, ops[id]));
    api.getTraceSpans.mockImplementation(async (id: string) => ({ spans: [makeSpan(`s-${id}`, id, ops[id])], total: 1 }));
    const { rerender } = render(TracePeekSheet, props());
    expect((await screen.findAllByText('first-op')).length).toBeGreaterThan(0);
    await rerender(props({ traceId: 'trace-bbbb-2222' }));
    expect((await screen.findAllByText('second-op')).length).toBeGreaterThan(0);
    expect(screen.queryByText('first-op')).toBeNull();
    expect(api.getTrace).toHaveBeenLastCalledWith('trace-bbbb-2222', 'p1');
  });

  it('a deleted trace shows the inline message and the header hints still step', async () => {
    api.getTrace.mockRejectedValueOnce(Object.assign(new Error('Not Found'), { status: 404 }));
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

  describe('a click outside', () => {
    async function open(html: string) {
      const p = props();
      const { container } = render(TracePeekSheet, p);
      const sheet = await screen.findByTestId('trace-peek-sheet');
      const page = document.createElement('div');
      page.innerHTML = html;
      container.appendChild(page);
      return { p, sheet, target: page.firstElementChild as HTMLElement };
    }

    it('closes the sheet, without triggering the control under the pointer', async () => {
      const { p, target } = await open('<button>filter</button>');
      const clicked = vi.fn();
      target.addEventListener('click', clicked);
      await fireEvent.click(target);
      expect(p.onClose).toHaveBeenCalledTimes(1);
      expect(clicked).not.toHaveBeenCalled();
    });

    it.each(['<div data-trace-row>row</div>', '<div data-span-row>row</div>', '<a href="#x">link</a>'])('leaves %s to the page', async (html) => {
      const { p, target } = await open(html);
      await fireEvent.click(target);
      expect(p.onClose).not.toHaveBeenCalled();
    });

    it('ignores clicks in the sheet, in other portals, and the end of a drag', async () => {
      const { p, sheet, target } = await open('<p>page</p>');
      await fireEvent.click(sheet);
      const portal = document.createElement('div');
      document.body.appendChild(portal);
      await fireEvent.click(portal);
      portal.remove();
      await fireEvent(target, new MouseEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10 }));
      await fireEvent.click(target, { clientX: 80, clientY: 10 });
      expect(p.onClose).not.toHaveBeenCalled();
    });
  });
});
