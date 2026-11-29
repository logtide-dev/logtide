import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';
import type { MetricsPanelConfig } from '@logtide/shared';
import MetricsPanelPreview from './MetricsPanelPreview.svelte';

vi.mock('$lib/components/metrics/v2/MetricSeriesView.svelte', async () => ({
  default: (await import('../../../../test-stubs/SeriesView.stub.svelte')).default,
}));

function config(metricName = 'system.cpu.utilization.total', extra: Partial<MetricsPanelConfig> = {}): MetricsPanelConfig {
  return {
    type: 'metrics',
    title: 'CPU',
    source: 'metrics',
    timeRange: '6h',
    query: {
      projectIds: ['p1'],
      queries: [{ id: 'A', metricName, aggregation: 'avg', filters: [{ scope: 'resource', key: 'host.name', op: 'eq', values: ['$host'] }], groupBy: [] }],
      formulas: [],
      interval: 'auto',
      compareTo: 'none',
      display: 'lines',
      unitOverride: null,
    },
    ...extra,
  } as MetricsPanelConfig;
}

const ok = { series: [], interval: '5m', queries: [], warnings: [] };

describe('MetricsPanelPreview', () => {
  it('runs the draft query over the panel range with the dashboard variable values', async () => {
    const api = { query: vi.fn().mockResolvedValue(ok) };
    render(MetricsPanelPreview, { config: config(), organizationId: 'org', variables: { host: 'vps-app' }, api, debounceMs: 0 });
    await waitFor(() => expect(api.query).toHaveBeenCalledTimes(1));
    const req = api.query.mock.calls[0][0];
    expect(req).toMatchObject({ organizationId: 'org', projectIds: ['p1'], variables: { host: 'vps-app' } });
    expect(Date.parse(req.to) - Date.parse(req.from)).toBe(6 * 3_600_000);
    expect(screen.getByText('CPU')).toBeInTheDocument();
  });

  it('reruns when the query changes, not when only the title or display change', async () => {
    const api = { query: vi.fn().mockResolvedValue(ok) };
    const view = render(MetricsPanelPreview, { config: config(), organizationId: 'org', api, debounceMs: 0 });
    await waitFor(() => expect(api.query).toHaveBeenCalledTimes(1));
    await view.rerender({ config: { ...config(), title: 'Renamed', query: { ...config().query, display: 'bars' } } });
    await new Promise((r) => setTimeout(r, 20));
    expect(api.query).toHaveBeenCalledTimes(1);
    await view.rerender({ config: config('system.memory.utilization') });
    await waitFor(() => expect(api.query).toHaveBeenCalledTimes(2));
    expect(api.query.mock.calls[1][0].queries[0].metricName).toBe('system.memory.utilization');
  });

  it('asks for a metric instead of querying an empty panel', async () => {
    const api = { query: vi.fn() };
    render(MetricsPanelPreview, { config: config(''), organizationId: 'org', api, debounceMs: 0 });
    expect(await screen.findByText(/Pick a metric below/)).toBeInTheDocument();
    expect(api.query).not.toHaveBeenCalled();
  });
});
