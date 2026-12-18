import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/svelte';

const setOption = vi.fn();
const dispatchAction = vi.fn();
const dispose = vi.fn();
const handlers: Record<string, (p: unknown) => void> = {};

vi.mock('echarts', () => ({
  init: () => ({
    setOption,
    dispatchAction,
    resize: vi.fn(),
    dispose,
    on: (name: string, fn: (p: unknown) => void) => {
      handlers[name] = fn;
    },
    off: vi.fn(),
  }),
}));

import TraceVolumeChart from './TraceVolumeChart.svelte';

const BUCKET = 300;
const start = Date.parse('2026-12-15T10:00:00.000Z');
const buckets = [0, 1, 2, 3].map((i) => ({
  time: new Date(start + i * BUCKET * 1000).toISOString(),
  total: 10 + i,
  errors: i,
}));

describe('TraceVolumeChart', () => {
  beforeEach(() => {
    setOption.mockClear();
    dispatchAction.mockClear();
    dispose.mockClear();
    for (const k of Object.keys(handlers)) delete handlers[k];
  });

  // echarts ignores the brush cursor when it comes before the option, so a drag would do nothing.
  it('arms the brush after the option is set', () => {
    render(TraceVolumeChart, { buckets, loading: false, bucketSeconds: BUCKET, onBrush: () => {} });
    const i = dispatchAction.mock.calls.map((c) => c[0].type).lastIndexOf('takeGlobalCursor');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(dispatchAction.mock.invocationCallOrder[i]).toBeGreaterThan(setOption.mock.invocationCallOrder.at(-1)!);
  });

  it('draws two stacked series with no toolbox', () => {
    render(TraceVolumeChart, { buckets, loading: false, bucketSeconds: BUCKET, onBrush: () => {} });
    const opt = setOption.mock.calls[setOption.mock.calls.length - 1][0];
    expect(opt.series).toHaveLength(2);
    expect(opt.toolbox).toEqual({ show: false });
    expect(screen.getByTestId('trace-volume-chart').className).toContain('md:h-24');
  });

  it('disposes the chart on unmount', () => {
    const { unmount } = render(TraceVolumeChart, {
      buckets,
      loading: false,
      bucketSeconds: BUCKET,
      onBrush: () => {},
    });
    unmount();
    expect(dispose).toHaveBeenCalled();
  });

  it('shows a skeleton of the same height and no spinner while loading', () => {
    const { container } = render(TraceVolumeChart, {
      buckets: [],
      loading: true,
      bucketSeconds: BUCKET,
      onBrush: () => {},
    });
    const skeleton = container.querySelector('.skeleton') as HTMLElement;
    expect(skeleton).toBeTruthy();
    expect(skeleton.parentElement?.className).toContain('md:h-24');
    expect(container.querySelector('.animate-spin')).toBeNull();
    expect(screen.queryByTestId('trace-volume-chart')).toBeNull();
  });

  it('says there are no traces for an empty series', () => {
    render(TraceVolumeChart, { buckets: [], loading: false, bucketSeconds: BUCKET, onBrush: () => {} });
    expect(screen.getByText('No traces in this range')).toBeInTheDocument();
    expect(screen.queryByTestId('trace-volume-chart')).toBeNull();
  });

  it('says there are no traces for an all-zero series', () => {
    render(TraceVolumeChart, {
      buckets: buckets.map((b) => ({ ...b, total: 0, errors: 0 })),
      loading: false,
      bucketSeconds: BUCKET,
      onBrush: () => {},
    });
    expect(screen.getByText('No traces in this range')).toBeInTheDocument();
  });

  it('a brush event calls onBrush with the mapped time range', () => {
    const onBrush = vi.fn();
    render(TraceVolumeChart, { buckets, loading: false, bucketSeconds: BUCKET, onBrush });
    handlers.brushSelected({ batch: [{ areas: [{ coordRange: [2, 1] }] }] });
    expect(onBrush).toHaveBeenCalledTimes(1);
    const range = onBrush.mock.calls[0][0];
    expect(range.from.getTime()).toBe(start + BUCKET * 1000);
    expect(range.to.getTime()).toBe(start + 3 * BUCKET * 1000);
  });

  it('a brush outside the data resets dedup so a later identical valid brush still emits', () => {
    const onBrush = vi.fn();
    render(TraceVolumeChart, { buckets, loading: false, bucketSeconds: BUCKET, onBrush });
    const valid = { batch: [{ areas: [{ coordRange: [1, 2] }] }] };
    handlers.brushSelected(valid);
    handlers.brushSelected({ batch: [{ areas: [{ coordRange: [40, 50] }] }] });
    handlers.brushSelected(valid);
    expect(onBrush).toHaveBeenCalledTimes(2);
  });

  it('clearing the brush calls onBrush(null)', () => {
    const onBrush = vi.fn();
    render(TraceVolumeChart, { buckets, loading: false, bucketSeconds: BUCKET, onBrush });
    handlers.brushSelected({ batch: [{ areas: [{ coordRange: [1, 2] }] }] });
    handlers.brushSelected({ batch: [{ areas: [] }] });
    expect(onBrush).toHaveBeenLastCalledWith(null);
  });
});
