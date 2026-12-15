import { describe, it, expect, vi, beforeEach } from 'vitest';

const getOperations = vi.hoisted(() => vi.fn());
vi.mock('$lib/api/traces', () => ({ tracesAPI: { getOperations } }));

import { createOperationBuckets } from './operation-bucket.svelte';

const START = '2026-10-22T10:00:00.000Z';
const row = { service: 'api', operation: 'GET /x', count: 50, p50Ms: 10, p95Ms: 100, p99Ms: 500 };

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

beforeEach(() => {
  getOperations.mockReset();
});

describe('createOperationBuckets', () => {
  it('returns null while loading, then the bucket, and asks for the hour before the trace', async () => {
    getOperations.mockResolvedValue([row]);
    const buckets = createOperationBuckets(() => 'p1', () => START);
    expect(buckets.bucketFor('api', 'GET /x', 700)).toBeNull();
    await flush();
    expect(buckets.bucketFor('api', 'GET /x', 700)).toBe('very slow');
    expect(buckets.bucketFor('api', 'GET /x', 5)).toBe('typical');
    expect(getOperations).toHaveBeenCalledWith({
      projectId: 'p1',
      from: '2026-10-22T09:00:00.000Z',
      to: START,
      service: 'api',
      operation: 'GET /x',
      kinds: 'all',
      limit: 1,
    });
  });

  it('returns null when the API only has a row for another operation', async () => {
    getOperations.mockResolvedValue([{ ...row, operation: 'GET /other' }]);
    const buckets = createOperationBuckets(() => 'p1', () => START);
    buckets.bucketFor('api', 'GET /x', 700);
    await flush();
    expect(buckets.bucketFor('api', 'GET /x', 700)).toBeNull();
  });

  it('calls the API once for the same pair, even across many calls', async () => {
    getOperations.mockResolvedValue([row]);
    const buckets = createOperationBuckets(() => 'p1', () => START);
    buckets.bucketFor('api', 'GET /x', 1);
    buckets.bucketFor('api', 'GET /x', 2);
    await flush();
    buckets.bucketFor('api', 'GET /x', 3);
    expect(getOperations).toHaveBeenCalledTimes(1);
    buckets.bucketFor('api', 'GET /y', 3);
    expect(getOperations).toHaveBeenCalledTimes(2);
  });

  it('has no data when the hour before holds fewer than 10 spans of the operation', async () => {
    getOperations.mockResolvedValue([{ ...row, count: 9 }]);
    const buckets = createOperationBuckets(() => 'p1', () => START);
    buckets.bucketFor('api', 'GET /x', 700);
    await flush();
    expect(buckets.bucketFor('api', 'GET /x', 700)).toBeNull();

    getOperations.mockResolvedValue([{ ...row, count: 10 }]);
    const enough = createOperationBuckets(() => 'p1', () => START);
    enough.bucketFor('api', 'GET /x', 700);
    await flush();
    expect(enough.bucketFor('api', 'GET /x', 700)).toBe('very slow');
  });

  it('returns null when no row comes back', async () => {
    getOperations.mockResolvedValue([]);
    const buckets = createOperationBuckets(() => 'p1', () => START);
    buckets.bucketFor('api', 'GET /x', 1);
    await flush();
    expect(buckets.bucketFor('api', 'GET /x', 1)).toBeNull();
    expect(getOperations).toHaveBeenCalledTimes(1);
  });

  it('caches an error as no data and does not retry', async () => {
    getOperations.mockRejectedValue(new Error('boom'));
    const buckets = createOperationBuckets(() => 'p1', () => START);
    buckets.bucketFor('api', 'GET /x', 1);
    await flush();
    expect(buckets.bucketFor('api', 'GET /x', 1)).toBeNull();
    expect(getOperations).toHaveBeenCalledTimes(1);
  });

  it('never sends an empty operation', async () => {
    const buckets = createOperationBuckets(() => 'p1', () => START);
    expect(buckets.bucketFor('api', '', 1)).toBeNull();
    await flush();
    expect(getOperations).not.toHaveBeenCalled();
  });
});
