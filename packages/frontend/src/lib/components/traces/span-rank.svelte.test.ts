import { describe, it, expect, vi, beforeEach } from 'vitest';

const getSpanRank = vi.hoisted(() => vi.fn());
vi.mock('$lib/api/traces', () => ({ tracesAPI: { getSpanRank } }));

import { createSpanRanks } from './span-rank.svelte';

const START = '2026-10-22T10:00:00.000Z';
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  getSpanRank.mockReset();
});

describe('createSpanRanks', () => {
  it('asks once per key and answers from the cache after', async () => {
    getSpanRank.mockResolvedValue({ below: 1100, equal: 20, total: 1240 });
    const ranks = createSpanRanks(() => 'p1', () => START);
    expect(ranks.rankFor('api', 'GET /a', 120)).toBeNull();
    await settle();
    expect(ranks.rankFor('api', 'GET /a', 120)).toEqual({ text: 'p89 of 1,240 in the last hour', slow: false });
    expect(ranks.rankFor('api', 'GET /a', 120)).not.toBeNull();
    expect(getSpanRank).toHaveBeenCalledTimes(1);
    expect(getSpanRank).toHaveBeenCalledWith({
      projectId: 'p1',
      service: 'api',
      operation: 'GET /a',
      durationMs: 120,
      from: '2026-10-22T09:00:00.000Z',
      to: '2026-10-22T09:59:59.999Z',
    });
  });

  it('a second duration of the same operation is a second request', async () => {
    getSpanRank.mockResolvedValue({ below: 5, equal: 1, total: 50 });
    const ranks = createSpanRanks(() => 'p1', () => START);
    ranks.rankFor('api', 'op', 10);
    ranks.rankFor('api', 'op', 11);
    await settle();
    expect(getSpanRank).toHaveBeenCalledTimes(2);
  });

  it('a rejected request caches nothing to show and is not retried', async () => {
    getSpanRank.mockRejectedValue(new Error('boom'));
    const ranks = createSpanRanks(() => 'p1', () => START);
    ranks.rankFor('api', 'op', 10);
    await settle();
    expect(ranks.rankFor('api', 'op', 10)).toBeNull();
    expect(getSpanRank).toHaveBeenCalledTimes(1);
  });

  it('a synchronous throw of the client is treated as a failure too', async () => {
    getSpanRank.mockImplementation(() => {
      throw new Error('sync');
    });
    const ranks = createSpanRanks(() => 'p1', () => START);
    expect(ranks.rankFor('api', 'op', 10)).toBeNull();
    await settle();
    expect(ranks.rankFor('api', 'op', 10)).toBeNull();
  });

  it('under ten samples shows nothing', async () => {
    getSpanRank.mockResolvedValue({ below: 3, equal: 1, total: 9 });
    const ranks = createSpanRanks(() => 'p1', () => START);
    ranks.rankFor('api', 'op', 10);
    await settle();
    expect(ranks.rankFor('api', 'op', 10)).toBeNull();
  });

  it('does not ask without an operation, a finite duration or a usable trace start', async () => {
    const ranks = createSpanRanks(() => 'p1', () => 'nope');
    expect(ranks.rankFor('api', '', 10)).toBeNull();
    expect(ranks.rankFor('api', 'op', NaN)).toBeNull();
    expect(ranks.rankFor('api', 'op', 10)).toBeNull();
    await settle();
    expect(getSpanRank).not.toHaveBeenCalled();
  });

  it('never serves an answer to another trace window or project', async () => {
    getSpanRank.mockResolvedValue({ below: 900, equal: 0, total: 1000 });
    let start = START;
    let project = 'p1';
    const ranks = createSpanRanks(() => project, () => start);
    ranks.rankFor('api', 'op', 10);
    await settle();
    expect(ranks.rankFor('api', 'op', 10)).not.toBeNull();
    start = '2026-10-22T12:00:00.000Z';
    expect(ranks.rankFor('api', 'op', 10)).toBeNull();
    project = 'p2';
    start = START;
    expect(ranks.rankFor('api', 'op', 10)).toBeNull();
    await settle();
    expect(getSpanRank).toHaveBeenCalledTimes(3);
  });

  it('keeps services and operations apart (no key collisions)', async () => {
    getSpanRank.mockResolvedValue({ below: 900, equal: 0, total: 1000 });
    const ranks = createSpanRanks(() => 'p1', () => START);
    ranks.rankFor('a|b', 'c', 1);
    ranks.rankFor('a', 'b|c', 1);
    await settle();
    expect(getSpanRank).toHaveBeenCalledTimes(2);
  });
});
