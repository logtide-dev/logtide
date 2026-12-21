import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../database/index.js';
import { capabilities } from '../../capabilities/facade.js';
import { withLimitLockWhenCapped } from '../../capabilities/limit-lock.js';
import { createTestContext } from '../helpers/factories.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('withLimitLockWhenCapped', () => {
  let orgId: string;

  beforeEach(async () => {
    const ctx = await createTestContext();
    orgId = ctx.organization.id;
    capabilities.invalidate(orgId);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setLimit(limit: number) {
    await db
      .insertInto('organization_entitlements')
      .values({
        organization_id: orgId,
        capability: 'monitors.max',
        enabled: null,
        limit_value: limit,
      })
      .execute();
    capabilities.invalidate(orgId);
  }

  async function overlap() {
    const events: string[] = [];
    const run = (name: string) =>
      withLimitLockWhenCapped(orgId, 'monitors.max', async () => {
        events.push(`${name}:start`);
        await sleep(40);
        events.push(`${name}:end`);
        return name;
      });
    const results = await Promise.all([run('a'), run('b')]);
    return { events, results };
  }

  it('runs fn once and takes no advisory lock when no limit is set', async () => {
    const spy = vi.spyOn(db, 'transaction');
    const fn = vi.fn(async () => 'done');
    const result = await withLimitLockWhenCapped(orgId, 'monitors.max', fn);
    expect(result).toBe('done');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(spy).not.toHaveBeenCalled();
  });

  it('lets overlapping calls interleave when no limit is set', async () => {
    const { events, results } = await overlap();
    expect(results).toEqual(['a', 'b']);
    expect(events.slice(0, 2).sort()).toEqual(['a:start', 'b:start']);
  });

  it('serializes overlapping calls when a finite limit is set', async () => {
    await setLimit(5);
    const spy = vi.spyOn(db, 'transaction');
    const { events } = await overlap();
    expect(spy).toHaveBeenCalled();
    // Either call may take the lock first; the other only starts once it ends.
    const first = events[0].split(':')[0];
    const second = first === 'a' ? 'b' : 'a';
    expect(events).toEqual([`${first}:start`, `${first}:end`, `${second}:start`, `${second}:end`]);
  });

  it('propagates errors from fn in both modes', async () => {
    await expect(
      withLimitLockWhenCapped(orgId, 'monitors.max', async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    await setLimit(1);
    await expect(
      withLimitLockWhenCapped(orgId, 'monitors.max', async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
  });
});
