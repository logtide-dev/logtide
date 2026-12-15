import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';

const setOption = vi.fn();
const dispose = vi.fn();
const resize = vi.fn();

vi.mock('echarts', () => ({
  init: () => ({ setOption, dispose, resize, on: vi.fn(), off: vi.fn(), dispatchAction: vi.fn() }),
}));

import AnalyzeSeries from './AnalyzeSeries.svelte';
import type { SpanAggregateGroup } from '$lib/api/traces';

const T0 = '2026-12-15T10:00:00.000Z';
const T1 = '2026-12-15T10:05:00.000Z';

function g(values: Array<string | null>, count = 10): SpanAggregateGroup {
  return {
    values,
    count,
    errorCount: 1,
    errorRate: 0.1,
    avgMs: 5,
    p50Ms: 4,
    p95Ms: 9,
    p99Ms: 12,
    sumMs: 50,
    series: [
      { time: T0, count, errorCount: 0, errorRate: 0, p50Ms: 1, p95Ms: 2, p99Ms: 3 },
      { time: T1, count, errorCount: 0, errorRate: 0, p50Ms: 1, p95Ms: 2, p99Ms: 3 },
    ],
  };
}

const groups = [g(['checkout'], 1240), g(['cart']), g([null])];

function props(over: Record<string, unknown> = {}) {
  return {
    groups,
    measure: 'count',
    bucketSeconds: 300,
    dims: [{ field: 'service' }],
    serviceOrder: ['cart', 'checkout'],
    loading: false,
    error: null,
    isolated: null,
    onIsolate: vi.fn(),
    onRetry: vi.fn(),
    ...over,
  };
}

describe('AnalyzeSeries', () => {
  beforeEach(() => {
    setOption.mockClear();
    dispose.mockClear();
  });

  it('draws one line per group with no toolbox', () => {
    render(AnalyzeSeries, props() as never);
    const opt = setOption.mock.calls.at(-1)![0];
    expect(opt.series).toHaveLength(3);
    expect(opt.toolbox).toEqual({ show: false });
  });

  it('disposes the chart on unmount', () => {
    const { unmount } = render(AnalyzeSeries, props() as never);
    unmount();
    expect(dispose).toHaveBeenCalled();
  });

  it('legend rows show the name and the measure, with (not set) for a null group', () => {
    render(AnalyzeSeries, props() as never);
    expect(screen.getByRole('button', { name: /checkout/ })).toHaveTextContent('1,240');
    expect(screen.getByRole('button', { name: /\(not set\)/ })).toBeInTheDocument();
  });

  it('clicking a legend row isolates it and clicking it again clears', async () => {
    const onIsolate = vi.fn();
    const { rerender } = render(AnalyzeSeries, props({ onIsolate }) as never);
    await fireEvent.click(screen.getByRole('button', { name: /checkout/ }));
    expect(onIsolate).toHaveBeenLastCalledWith(JSON.stringify(['checkout']));
    await rerender(props({ onIsolate, isolated: JSON.stringify(['checkout']) }) as never);
    const row = screen.getByRole('button', { name: /checkout/ });
    expect(row).toHaveAttribute('aria-pressed', 'true');
    await fireEvent.click(row);
    expect(onIsolate).toHaveBeenLastCalledWith(null);
  });

  it('shows a skeleton while loading and no chart', () => {
    const { container } = render(AnalyzeSeries, props({ loading: true, groups: [] }) as never);
    expect(container.querySelector('.skeleton')).toBeTruthy();
    expect(screen.queryByTestId('analyze-series-chart')).toBeNull();
  });

  it('says no spans match for an empty list', () => {
    render(AnalyzeSeries, props({ groups: [] }) as never);
    expect(screen.getByText('No spans match')).toBeInTheDocument();
  });

  it('shows the error with a retry', async () => {
    const onRetry = vi.fn();
    render(AnalyzeSeries, props({ error: 'Boom', onRetry }) as never);
    expect(screen.getByRole('alert')).toHaveTextContent('Boom');
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalled();
  });

  it('a timeout gets its own heading', () => {
    render(AnalyzeSeries, props({ error: 'This query took too long.', timedOut: true }) as never);
    expect(screen.getByText('The query timed out')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});
