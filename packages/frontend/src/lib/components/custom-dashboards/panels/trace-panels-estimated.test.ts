import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ setOption: vi.fn() }));
vi.mock('echarts', () => ({
  init: () => ({ setOption: h.setOption, resize: vi.fn(), dispose: vi.fn() }),
}));
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
    unobserve() {}
  },
);

import TraceVolumePanel from './TraceVolumePanel.svelte';
import TraceLatencyPanel from './TraceLatencyPanel.svelte';

function volume(estimated?: boolean) {
  return {
    series: [{ time: '2026-12-16T10:00:00Z', total: 23.333333333333332, errors: 0.4 }],
    serviceName: null,
    timeRange: '24h',
    bucket: 'hour',
    ...(estimated === undefined ? {} : { estimated }),
  };
}
const volumeProps = (data: unknown) => ({
  config: { showErrors: true } as never,
  data,
  loading: false,
  error: null,
});

describe('trace dashboard panels estimated marks (FW03)', () => {
  beforeEach(() => h.setOption.mockClear());

  it('volume: tooltip values are rounded, marked, never 0 for non-zero, hint shown', () => {
    render(TraceVolumePanel, { props: volumeProps(volume(true)) });
    const opt = h.setOption.mock.calls.at(-1)![0];
    expect(opt.tooltip.valueFormatter(23.333333333333332)).toBe('~23');
    expect(opt.tooltip.valueFormatter(0.4)).toBe('~1');
    expect(opt.yAxis.axisLabel.formatter(23.333333333333332)).toBe('23');
    expect(screen.getByTestId('estimated-hint')).toBeInTheDocument();
  });

  it('volume: an exact or older response is unmarked and has no hint', () => {
    render(TraceVolumePanel, { props: volumeProps(volume()) });
    const opt = h.setOption.mock.calls.at(-1)![0];
    expect(opt.tooltip.valueFormatter(1234)).toBe('1,234');
    expect(screen.queryByTestId('estimated-hint')).toBeNull();
  });

  it('latency: hint when estimated, none otherwise', () => {
    const series = [{ time: '2026-12-16T10:00:00Z', p50: 1, p95: 2, p99: 3, spanCount: 10, errorRate: 0 }];
    const cfg = { showPercentiles: ['p50', 'p95'] } as never;
    const { unmount } = render(TraceLatencyPanel, {
      props: { config: cfg, data: { series, serviceName: null, estimated: true }, loading: false, error: null },
    });
    expect(screen.getByTestId('estimated-hint')).toBeInTheDocument();
    unmount();
    render(TraceLatencyPanel, {
      props: { config: cfg, data: { series, serviceName: null }, loading: false, error: null },
    });
    expect(screen.queryByTestId('estimated-hint')).toBeNull();
  });
});
