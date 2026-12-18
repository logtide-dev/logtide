import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';

const setOption = vi.fn();
const dispatchAction = vi.fn();
const handlers: Record<string, (p: unknown) => void> = {};

vi.mock('echarts', () => ({
  init: () => ({
    setOption,
    dispatchAction,
    resize: vi.fn(),
    dispose: vi.fn(),
    on: (name: string, fn: (p: unknown) => void) => {
      handlers[name] = fn;
    },
    off: vi.fn(),
  }),
}));

import LatencyHistogram from './LatencyHistogram.svelte';

const bounds = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 30000, 60000];
const counts: number[] = [...bounds.map((_, i) => (i === 7 ? 40 : i === 8 ? 10 : 1)), 0];
const data = { bounds, counts };
const noSelection = { minMs: null, maxMs: null };

function lastOption(): any {
  return setOption.mock.calls[setOption.mock.calls.length - 1][0];
}

describe('LatencyHistogram', () => {
  beforeEach(() => {
    setOption.mockClear();
    dispatchAction.mockClear();
    for (const k of Object.keys(handlers)) delete handlers[k];
  });

  // echarts ignores the brush cursor when it comes before the option, so a drag would do nothing.
  it('arms the brush after the option is set', () => {
    render(LatencyHistogram, { data, loading: false, selection: noSelection, onBrush: () => {} });
    const i = dispatchAction.mock.calls.map((c) => c[0].type).lastIndexOf('takeGlobalCursor');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(dispatchAction.mock.invocationCallOrder[i]).toBeGreaterThan(setOption.mock.invocationCallOrder.at(-1)!);
  });

  it('passes one bar series with counts to echarts', () => {
    render(LatencyHistogram, { data, loading: false, selection: noSelection, onBrush: () => {} });
    const opt = lastOption();
    expect(opt.series).toHaveLength(1);
    expect(opt.series[0].type).toBe('bar');
    const values = opt.series[0].data.map((d: any) => (typeof d === 'number' ? d : d.value));
    expect(values).toEqual(counts);
    expect(opt.xAxis.data).toHaveLength(counts.length);
  });

  it('highlights buckets inside the selection', () => {
    render(LatencyHistogram, {
      data,
      loading: false,
      selection: { minMs: 100, maxMs: 500 },
      onBrush: () => {},
    });
    const items = lastOption().series[0].data;
    expect(items[7].itemStyle.opacity).toBe(1);
    expect(items[8].itemStyle.opacity).toBe(1);
    expect(items[3].itemStyle.opacity).toBeLessThan(1);
  });

  it('shows the empty state when every count is 0', () => {
    render(LatencyHistogram, {
      data: { bounds, counts: counts.map(() => 0) },
      loading: false,
      selection: noSelection,
      onBrush: () => {},
    });
    expect(screen.getByText('No requests in this range')).toBeInTheDocument();
  });

  it('Clear selection calls onBrush(null)', async () => {
    const onBrush = vi.fn();
    render(LatencyHistogram, {
      data,
      loading: false,
      selection: { minMs: 100, maxMs: 500 },
      onBrush,
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
    expect(onBrush).toHaveBeenCalledWith(null);
  });

  it('hides Clear selection without a selection', () => {
    render(LatencyHistogram, { data, loading: false, selection: noSelection, onBrush: () => {} });
    expect(screen.queryByRole('button', { name: 'Clear selection' })).toBeNull();
  });

  it('external selection clear wipes the brush and allows re-brushing the same range', async () => {
    const onBrush = vi.fn();
    const { rerender } = render(LatencyHistogram, {
      data,
      loading: false,
      selection: noSelection,
      onBrush,
    });
    const evt = { batch: [{ areas: [{ coordRange: [8, 7] }] }] };
    handlers.brushSelected(evt);
    expect(onBrush).toHaveBeenCalledTimes(1);
    await rerender({ data, loading: false, selection: { minMs: 100, maxMs: 500 }, onBrush });
    dispatchAction.mockClear();
    await rerender({ data, loading: false, selection: noSelection, onBrush });
    expect(dispatchAction).toHaveBeenCalledWith({ type: 'brush', areas: [] });
    handlers.brushSelected(evt);
    expect(onBrush).toHaveBeenCalledTimes(2);
  });

  it('a brush event calls onBrush with the mapped range', () => {
    const onBrush = vi.fn();
    render(LatencyHistogram, { data, loading: false, selection: noSelection, onBrush });
    handlers.brushSelected({ batch: [{ areas: [{ coordRange: [8, 7] }] }] });
    expect(onBrush).toHaveBeenCalledWith({ minMs: 100, maxMs: 500 });
  });
});

describe('LatencyHistogram compact', () => {
  beforeEach(() => {
    setOption.mockClear();
    for (const k of Object.keys(handlers)) delete handlers[k];
  });

  it('is as tall as the log volume histogram', () => {
    render(LatencyHistogram, { data, loading: false, selection: noSelection, onBrush: () => {}, compact: true });
    expect(screen.getByTestId('latency-histogram').className).toContain('md:h-24');
  });

  it('keeps the default height without compact', () => {
    render(LatencyHistogram, { data, loading: false, selection: noSelection, onBrush: () => {} });
    expect(screen.getByTestId('latency-histogram').className).toContain('h-48');
  });

  it('has no toolbox in both modes', () => {
    render(LatencyHistogram, { data, loading: false, selection: noSelection, onBrush: () => {} });
    expect(lastOption().toolbox).toEqual({ show: false });
    render(LatencyHistogram, { data, loading: false, selection: noSelection, onBrush: () => {}, compact: true });
    expect(lastOption().toolbox).toEqual({ show: false });
  });

  it('keeps the brush behavior', () => {
    const onBrush = vi.fn();
    render(LatencyHistogram, { data, loading: false, selection: noSelection, onBrush, compact: true });
    handlers.brushSelected({ batch: [{ areas: [{ coordRange: [8, 7] }] }] });
    expect(onBrush).toHaveBeenCalledWith({ minMs: 100, maxMs: 500 });
  });

  it('shows a skeleton of the same height while loading', () => {
    const { container } = render(LatencyHistogram, {
      data: null,
      loading: true,
      selection: noSelection,
      onBrush: () => {},
      compact: true,
    });
    expect(container.querySelector('.skeleton')?.parentElement?.className).toContain('md:h-24');
  });
});

describe('LatencyHistogram estimated', () => {
  const tooltip = (d: typeof data & { estimated?: boolean }) => {
    setOption.mockClear();
    render(LatencyHistogram, { data: d, loading: false, selection: noSelection, onBrush: () => {} });
    return lastOption().tooltip.formatter({ dataIndex: 7, value: 40.4 }) as string;
  };

  it('marks the tooltip and rounds the count when the counts are estimated', () => {
    const html = tooltip({ ...data, estimated: true });
    expect(html).toContain('~40');
    expect(html).toContain('estimated');
  });

  it('shows the hint on the full chart only, so the strip keeps its height', () => {
    render(LatencyHistogram, { data: { ...data, estimated: true }, loading: false, selection: noSelection, onBrush: () => {} });
    expect(screen.getByTestId('estimated-hint')).toBeInTheDocument();
  });

  it('stays plain without the flag', () => {
    expect(tooltip(data)).not.toMatch(/~|estimated/);
    expect(screen.queryByTestId('estimated-hint')).toBeNull();
  });
});
