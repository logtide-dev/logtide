import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';

const setOption = vi.fn();
// One handler map per chart, keyed by the container's data-testid.
const handlers: Record<string, Record<string, (p: unknown) => void>> = {};

vi.mock('echarts', () => ({
  init: (el: HTMLElement) => {
    const key = el.getAttribute('data-testid') ?? 'unknown';
    handlers[key] = {};
    return {
    setOption,
    dispatchAction: vi.fn(),
    resize: vi.fn(),
    dispose: vi.fn(),
    on: (name: string, fn: (p: unknown) => void) => {
      handlers[key][name] = fn;
    },
    off: vi.fn(),
    };
  },
}));

import TraceChartsStrip from './TraceChartsStrip.svelte';

const start = Date.parse('2026-12-15T10:00:00.000Z');
const buckets = [0, 1].map((i) => ({
  time: new Date(start + i * 300000).toISOString(),
  total: 5,
  errors: 1,
}));
const bounds = [1, 10, 100];
const histogram = { data: { bounds, counts: [1, 2, 3, 0] }, loading: false };

describe('TraceChartsStrip', () => {
  it('renders both charts at 48px, side by side on desktop and stacked on phones', () => {
    const { container } = render(TraceChartsStrip, {
      volume: { buckets, loading: false, bucketSeconds: 300 },
      histogram,
      selection: { minMs: null, maxMs: null },
      onBrushTime: () => {},
      onBrushDuration: () => {},
    });
    expect(screen.getByTestId('trace-volume-chart').className).toContain('h-[48px]');
    expect(screen.getByTestId('latency-histogram').className).toContain('h-[48px]');
    const grid = container.firstElementChild as HTMLElement;
    expect(grid.className).toContain('grid-cols-1');
    expect(grid.className).toContain('md:grid-cols-2');
  });

  function mountStrip() {
    const onBrushTime = vi.fn();
    const onBrushDuration = vi.fn();
    render(TraceChartsStrip, {
      volume: { buckets, loading: false, bucketSeconds: 300 },
      histogram,
      selection: { minMs: null, maxMs: null },
      onBrushTime,
      onBrushDuration,
    });
    return { onBrushTime, onBrushDuration };
  }

  it('a time brush calls onBrushTime only', () => {
    const { onBrushTime, onBrushDuration } = mountStrip();
    handlers['trace-volume-chart'].brushSelected({ batch: [{ areas: [{ coordRange: [0, 1] }] }] });
    expect(onBrushTime).toHaveBeenCalledTimes(1);
    const range = onBrushTime.mock.calls[0][0];
    expect(range.from.getTime()).toBe(start);
    expect(range.to.getTime()).toBe(start + 600000);
    expect(onBrushDuration).not.toHaveBeenCalled();
  });

  it('a duration brush calls onBrushDuration only', () => {
    const { onBrushTime, onBrushDuration } = mountStrip();
    handlers['latency-histogram'].brushSelected({ batch: [{ areas: [{ coordRange: [1, 2] }] }] });
    expect(onBrushDuration).toHaveBeenCalledWith({ minMs: 1, maxMs: 100 });
    expect(onBrushTime).not.toHaveBeenCalled();
  });
});
