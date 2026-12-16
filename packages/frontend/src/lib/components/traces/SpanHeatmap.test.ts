import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';

const setOption = vi.fn();
const dispose = vi.fn();
const dispatchAction = vi.fn();
const handlers: Record<string, (p: unknown) => void> = {};

vi.mock('echarts', () => ({
  init: () => ({
    setOption,
    dispose,
    dispatchAction,
    resize: vi.fn(),
    off: vi.fn(),
    on: (name: string, fn: (p: unknown) => void) => {
      handlers[name] = fn;
    },
  }),
}));

import SpanHeatmap from './SpanHeatmap.svelte';
import type { SpanHeatmapResponse } from '$lib/api/traces';

const BOUNDS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 30000, 60000];
const t0 = Date.parse('2026-12-15T10:00:00.000Z');
const from = new Date(t0);
const to = new Date(t0 + 11 * 300_000);
const data: SpanHeatmapResponse = {
  bounds: BOUNDS,
  bucketSeconds: 300,
  cells: [
    { time: new Date(t0).toISOString(), bucket: 3, count: 10, errorCount: 2 },
    { time: new Date(t0 + 300_000).toISOString(), bucket: 4, count: 3, errorCount: 0 },
  ],
};

function props(over: Record<string, unknown> = {}) {
  return { data, loading: false, error: null, from, to, showErrors: false, onSelect: vi.fn(), onRetry: vi.fn(), ...over };
}

const brush = (x: [number, number], y: [number, number]) =>
  handlers.brushSelected({ batch: [{ areas: [{ coordRange: [x, y] }] }] });

describe('SpanHeatmap', () => {
  beforeEach(() => {
    setOption.mockClear();
    dispose.mockClear();
    dispatchAction.mockClear();
    for (const k of Object.keys(handlers)) delete handlers[k];
  });

  // echarts ignores the brush cursor when it comes before the option, so a drag would do nothing.
  it('arms the brush after the option is set', () => {
    render(SpanHeatmap, props() as never);
    const i = dispatchAction.mock.calls.map((c) => c[0].type).lastIndexOf('takeGlobalCursor');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(dispatchAction.mock.invocationCallOrder[i]).toBeGreaterThan(setOption.mock.invocationCallOrder.at(-1)!);
  });

  it('draws the heatmap with no toolbox', () => {
    render(SpanHeatmap, props() as never);
    const opt = setOption.mock.calls.at(-1)![0];
    expect(opt.series[0].type).toBe('heatmap');
    expect(opt.toolbox).toEqual({ show: false });
    expect(screen.getByTestId('span-heatmap')).toBeInTheDocument();
  });

  it('arms the rectangle brush', () => {
    render(SpanHeatmap, props() as never);
    expect(dispatchAction).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'takeGlobalCursor', brushOption: expect.objectContaining({ brushType: 'rect' }) })
    );
  });

  it('calls onSelect once per brush', () => {
    const p = props();
    render(SpanHeatmap, p as never);
    brush([2, 4], [3, 5]);
    brush([2, 4], [3, 5]);
    expect(p.onSelect).toHaveBeenCalledTimes(1);
    const sel = (p.onSelect as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(sel.from.getTime()).toBe(t0 + 2 * 300_000);
    expect(sel.to.getTime()).toBe(t0 + 4 * 300_000 + 300_000 - 1);
    expect(sel.minMs).toBe(6);
    expect(sel.maxMs).toBe(50);
    brush([1, 1], [0, 0]);
    expect(p.onSelect).toHaveBeenCalledTimes(2);
  });

  it('rounds fractional category positions and clamps to the axes', () => {
    const p = props();
    render(SpanHeatmap, p as never);
    brush([-3, 40], [-1, 99]);
    const sel = (p.onSelect as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(sel.from.getTime()).toBe(t0);
    expect(sel.minMs).toBeNull();
    expect(sel.maxMs).toBeNull();
  });

  it('ignores a brush that is cleared', () => {
    const p = props();
    render(SpanHeatmap, p as never);
    handlers.brushSelected({ batch: [{ areas: [] }] });
    expect(p.onSelect).not.toHaveBeenCalled();
  });

  it('disposes the chart on unmount', () => {
    const { unmount } = render(SpanHeatmap, props() as never);
    unmount();
    expect(dispose).toHaveBeenCalled();
  });

  it('shows a skeleton while loading and a retry on error', async () => {
    const { container, unmount } = render(SpanHeatmap, props({ loading: true, data: null }) as never);
    expect(container.querySelector('.skeleton')).toBeTruthy();
    expect(screen.queryByTestId('span-heatmap')).toBeNull();
    unmount();
    const p = props({ error: 'Nope', data: null });
    render(SpanHeatmap, p as never);
    expect(screen.getByRole('alert')).toHaveTextContent('Nope');
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(p.onRetry).toHaveBeenCalled();
  });

  it('a timeout has its own heading', () => {
    render(SpanHeatmap, props({ error: 'Too slow', timedOut: true, data: null }) as never);
    expect(screen.getByText('The query timed out')).toBeInTheDocument();
  });

  it('says there are no spans for a dataset without cells', () => {
    render(SpanHeatmap, props({ data: { ...data, cells: [] } }) as never);
    expect(screen.getByText('No spans in this range')).toBeInTheDocument();
    expect(screen.queryByTestId('span-heatmap')).toBeNull();
  });

  it('says there are no errors when the toggle is on and none exist', () => {
    render(
      SpanHeatmap,
      props({ showErrors: true, data: { ...data, cells: [{ ...data.cells[1] }] } }) as never
    );
    expect(screen.getByText('No errors in this range')).toBeInTheDocument();
  });

  it('redraws when the errors toggle changes', async () => {
    const { rerender } = render(SpanHeatmap, props() as never);
    const before = setOption.mock.calls.length;
    await rerender(props({ showErrors: true }) as never);
    expect(setOption.mock.calls.length).toBeGreaterThan(before);
  });
});
