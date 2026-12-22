// A total that is not exact goes out marked: an estimate, or a lower bound.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { reservoir } from '../../../database/reservoir.js';
import { queryService } from '../../../modules/query/service.js';

const PROJECT = '00000000-0000-4000-8000-000000000001';
const log = (i: number) => ({ id: `l${i}`, time: new Date(), projectId: PROJECT, service: 'api', level: 'info' as const, message: 'boom' });

function engineAnswers(rows: number, hasMore: boolean, counted: { count: number; accuracy?: 'estimate' | 'lowerBound' }) {
  vi.spyOn(reservoir, 'query').mockResolvedValue({ logs: Array.from({ length: rows }, (_, i) => log(i)), total: rows, hasMore, limit: 50, offset: 0 });
  vi.spyOn(reservoir, 'countEstimate').mockResolvedValue(counted);
}
const search = (over: { offset?: number; cursor?: string } = {}) =>
  queryService.queryLogs({ projectId: PROJECT, q: '~("boom")', limit: 50, skipCache: true, ...over });

describe('QueryService.queryLogs totals', () => {
  afterEach(() => vi.restoreAllMocks());

  it('adds no field to a whole count', async () => {
    engineAnswers(50, true, { count: 900 });
    const result = await search();
    expect(result.total).toBe(900);
    expect(result).not.toHaveProperty('totalAccuracy');
  });

  it('keeps an estimate marked as one, never under the rows it returns', async () => {
    engineAnswers(50, true, { count: 20, accuracy: 'estimate' });
    expect(await search()).toMatchObject({ total: 51, totalAccuracy: 'estimate' });
    engineAnswers(50, true, { count: 80_000, accuracy: 'estimate' });
    expect(await search()).toMatchObject({ total: 80_000, totalAccuracy: 'estimate' });
  });

  it('marks a floor, never under the rows it returns', async () => {
    engineAnswers(50, true, { count: 0, accuracy: 'lowerBound' });
    expect(await search()).toMatchObject({ total: 51, totalAccuracy: 'lowerBound' });
    engineAnswers(50, true, { count: 4000, accuracy: 'lowerBound' });
    expect(await search()).toMatchObject({ total: 4000, totalAccuracy: 'lowerBound' });
  });

  it('counts the pages before an offset into the floor', async () => {
    engineAnswers(50, true, { count: 3, accuracy: 'lowerBound' });
    expect(await search({ offset: 100 })).toMatchObject({ total: 151, totalAccuracy: 'lowerBound' });
    engineAnswers(0, false, { count: 3, accuracy: 'lowerBound' });
    expect(await search({ offset: 500 })).toMatchObject({ total: 3, totalAccuracy: 'lowerBound' });
  });

  it('knows the whole total when the rows reach the end', async () => {
    engineAnswers(7, false, { count: 2, accuracy: 'lowerBound' });
    const result = await search();
    expect(result.total).toBe(7);
    expect(result).not.toHaveProperty('totalAccuracy');
    engineAnswers(7, false, { count: 2, accuracy: 'lowerBound' });
    expect((await search({ offset: 100 })).total).toBe(107);
  });

  it('cannot tell from a cursor page how many came before it', async () => {
    engineAnswers(7, false, { count: 60, accuracy: 'lowerBound' });
    expect(await search({ cursor: 'c' })).toMatchObject({ total: 60, totalAccuracy: 'lowerBound' });
  });
});
