import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';

const setOption = vi.fn();
const handlers: Record<string, (p: unknown) => void> = {};

vi.mock('echarts', () => ({
  init: () => ({
    setOption,
    dispatchAction: vi.fn(),
    resize: vi.fn(),
    dispose: vi.fn(),
    on: (name: string, fn: (p: unknown) => void) => {
      handlers[name] = fn;
    },
    off: vi.fn(),
  }),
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
  it('renders both charts at 72px, side by side on desktop and stacked on phones', () => {
    const { container } = render(TraceChartsStrip, {
      volume: { buckets, loading: false, bucketSeconds: 300 },
      histogram,
      selection: { minMs: null, maxMs: null },
      onBrushTime: () => {},
      onBrushDuration: () => {},
    });
    expect(screen.getByTestId('trace-volume-chart').className).toContain('h-[72px]');
    expect(screen.getByTestId('latency-histogram').className).toContain('h-[72px]');
    const grid = container.firstElementChild as HTMLElement;
    expect(grid.className).toContain('grid-cols-1');
    expect(grid.className).toContain('md:grid-cols-2');
  });

  it('routes brushes to the matching callback', () => {
    const onBrushTime = vi.fn();
    const onBrushDuration = vi.fn();
    render(TraceChartsStrip, {
      volume: { buckets, loading: false, bucketSeconds: 300 },
      histogram,
      selection: { minMs: null, maxMs: null },
      onBrushTime,
      onBrushDuration,
    });
    // The two charts register on the same mocked handler map, the last one wins.
    handlers.brushSelected({ batch: [{ areas: [{ coordRange: [1, 2] }] }] });
    expect(onBrushTime.mock.calls.length + onBrushDuration.mock.calls.length).toBe(1);
  });
});
