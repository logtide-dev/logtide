import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/svelte';

const api = vi.hoisted(() => ({
  getHealthStats: vi.fn(),
  getDatabaseStats: vi.fn(),
  getPerformanceStats: vi.fn(),
  getRedisStats: vi.fn(),
  getCompressionStats: vi.fn(),
  getContinuousAggregates: vi.fn(),
  getSlowQueries: vi.fn(),
  getIngestionHealth: vi.fn(),
  getEmailStatus: vi.fn(),
}));

vi.mock('$lib/api/admin', () => ({ adminAPI: api }));

import Page from './+page.svelte';

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset().mockReturnValue(new Promise(() => {}));
});

describe('system health continuous aggregates', () => {
  const aggregate = (viewName: string, totalRows: number) => ({
    viewName,
    totalRows,
    refreshInterval: '01:00:00',
    lastRefresh: null,
  });

  it('says the size is not known instead of a negative row count', async () => {
    api.getContinuousAggregates.mockResolvedValue({
      aggregates: [aggregate('logs_hourly_stats', -1), aggregate('logs_daily_stats', 12)],
    });
    render(Page);
    expect(await screen.findByText(/size not known/)).toBeInTheDocument();
    expect(screen.getByText(/12 rows/)).toBeInTheDocument();
    expect(screen.queryByText(/-1 rows/)).toBeNull();
  });
});
