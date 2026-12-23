// Dashboard figures built on a count that is not exact say so.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CountParams, CountResult } from '@logtide/reservoir';
import { reservoir } from '../../../database/reservoir.js';
import { dashboardService } from '../../../modules/dashboard/service.js';
import { createTestContext } from '../../helpers/factories.js';

async function statsWith(answer: (params: CountParams) => CountResult) {
  const { project } = await createTestContext();
  vi.spyOn(reservoir, 'countEstimate').mockImplementation(async (params) => answer(params));
  vi.spyOn(reservoir, 'count').mockResolvedValue({ count: 1 });
  vi.spyOn(reservoir, 'distinct').mockResolvedValue({ values: [] });
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return (dashboardService as any).getStatsFromAggregate(
    [project.id], today, new Date(today.getTime() - 86_400_000), new Date(now.getTime() - 3_600_000), new Date(now.getTime() - 7_200_000),
  );
}

describe('DashboardService totals that are not exact', () => {
  afterEach(() => vi.restoreAllMocks());

  it('adds no field to exact figures', async () => {
    const stats = await statsWith(() => ({ count: 60_000 }));
    for (const stat of Object.values(stats)) expect(stat).not.toHaveProperty('accuracy');
  });

  it('marks what comes from an estimate', async () => {
    const stats = await statsWith(() => ({ count: 60_000, accuracy: 'estimate' }));
    expect(stats.totalLogsToday.accuracy).toBe('estimate');
    expect(stats.errorRate.accuracy).toBe('estimate');
    expect(stats.avgThroughput.accuracy).toBe('estimate');
    expect(stats.activeServices).not.toHaveProperty('accuracy');
  });

  it('marks a lower bound and draws no trend from it', async () => {
    const stats = await statsWith(() => ({ count: 0, accuracy: 'lowerBound' }));
    expect(stats.totalLogsToday).toMatchObject({ accuracy: 'lowerBound', trend: 0 });
    expect(stats.errorRate).toMatchObject({ accuracy: 'lowerBound', trend: 0 });
    expect(stats.avgThroughput).toMatchObject({ accuracy: 'lowerBound', trend: 0 });
  });
});
