import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';
import type { TraceRecord } from '$lib/api/traces';

const getTraces = vi.hoisted(() => vi.fn());
vi.mock('$lib/api/traces', () => ({ tracesAPI: { getTraces } }));

import CompareDialog from './CompareDialog.svelte';

function trace(id: string, over: Partial<TraceRecord> = {}): TraceRecord {
  return {
    trace_id: id,
    service_name: 'api',
    root_service_name: 'api',
    root_operation_name: 'POST /checkout',
    start_time: '2026-12-15T10:00:00.000Z',
    end_time: '2026-12-15T10:00:01.000Z',
    duration_ms: 1234,
    span_count: 5,
    error: false,
    ...over,
  };
}

const current = trace('current-trace');

function setup(over: Record<string, unknown> = {}) {
  const props = { open: true, projectId: 'p1', trace: current, onClose: vi.fn(), onCompare: vi.fn(), ...over };
  render(CompareDialog, props as never);
  return props;
}

const rows = () => document.querySelectorAll<HTMLElement>('[data-compare-candidate]');

describe('CompareDialog', () => {
  beforeEach(() => {
    getTraces.mockReset();
    getTraces.mockResolvedValue({ traces: [trace('a'), trace('b', { error: true, duration_ms: 90 })], total: 2 });
  });

  it('asks for recent traces of the same root service and operation, newest first, last 24 hours', async () => {
    const before = Date.now();
    setup();
    await waitFor(() => expect(getTraces).toHaveBeenCalledTimes(1));
    const q = getTraces.mock.calls[0][0];
    expect(q).toMatchObject({
      projectId: 'p1',
      rootService: ['api'],
      operationExact: 'POST /checkout',
      sortBy: 'start_time',
      sortOrder: 'desc',
      limit: 9,
    });
    const to = Date.parse(q.to);
    expect(to).toBeGreaterThanOrEqual(before);
    expect(to - Date.parse(q.from)).toBe(24 * 3600_000);
  });

  it('sends the root filters verbatim', async () => {
    const odd = 'GET /a?b=c&d#e,f "q" 100%_';
    setup({ trace: trace('x', { root_operation_name: odd, root_service_name: 'svc,one' }) });
    await waitFor(() => expect(getTraces).toHaveBeenCalled());
    expect(getTraces.mock.calls[0][0].operationExact).toBe(odd);
    expect(getTraces.mock.calls[0][0].rootService).toEqual(['svc,one']);
  });

  it('lists at most 8, never the current trace, with duration and status', async () => {
    getTraces.mockResolvedValue({
      traces: [trace('current-trace'), ...Array.from({ length: 9 }, (_, i) => trace(`t${i}`, { error: i === 0 }))],
      total: 10,
    });
    setup();
    await waitFor(() => expect(rows()).toHaveLength(8));
    expect(document.body.textContent).not.toContain('current-trace');
    expect(rows()[0]).toHaveTextContent('1.23s');
    expect(rows()[0]).toHaveTextContent('Failed');
    expect(rows()[1]).toHaveTextContent('OK');
  });

  it('compares with a picked row', async () => {
    const p = setup();
    await waitFor(() => expect(rows()).toHaveLength(2));
    await fireEvent.click(within(rows()[1]).getByRole('button'));
    expect(p.onCompare).toHaveBeenCalledWith('b');
  });

  it('trims a pasted trace id and ignores an empty one', async () => {
    const p = setup();
    const input = await screen.findByLabelText('Trace id');
    await fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(p.onCompare).not.toHaveBeenCalled();
    await fireEvent.input(input, { target: { value: '   ' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(p.onCompare).not.toHaveBeenCalled();
    await fireEvent.input(input, { target: { value: '  abc123  ' } });
    await fireEvent.submit(input.closest('form')!);
    expect(p.onCompare).toHaveBeenCalledWith('abc123');
  });

  it('allows the current trace id, which compares with itself', async () => {
    const p = setup();
    const input = await screen.findByLabelText('Trace id');
    await fireEvent.input(input, { target: { value: 'current-trace' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(p.onCompare).toHaveBeenCalledWith('current-trace');
  });

  it('says so when there is nothing else, and still allows pasting', async () => {
    getTraces.mockResolvedValue({ traces: [trace('current-trace')], total: 1 });
    setup();
    expect(
      await screen.findByText('No other recent traces for this operation. Paste a trace id instead.'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Trace id')).toBeInTheDocument();
  });

  it('still allows pasting when the list fails', async () => {
    getTraces.mockRejectedValue(new Error('down'));
    const p = setup();
    expect(await screen.findByText(/Could not load recent traces/)).toBeInTheDocument();
    const input = screen.getByLabelText('Trace id');
    await fireEvent.input(input, { target: { value: 'zzz' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(p.onCompare).toHaveBeenCalledWith('zzz');
  });

  it('loads nothing while closed', async () => {
    setup({ open: false });
    await new Promise((r) => setTimeout(r, 30));
    expect(getTraces).not.toHaveBeenCalled();
  });
});
