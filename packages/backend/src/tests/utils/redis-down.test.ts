// Rate limits and cache while Redis is away: a client that keeps commands until it is back. No database.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';

/** Keeps commands while not ready, then runs them in the order they came, as ioredis does. */
const redis = vi.hoisted(() => {
  const data = new Map<string, string>();
  const counts = new Map<string, number>();
  let kept: Array<() => void> = [];
  const run = <T>(work: () => T) =>
    new Promise<T>((resolve) => {
      const start = () => resolve(work());
      if (client.status === 'ready') start();
      else kept.push(start);
    });
  const client = {
    status: 'ready',
    data,
    kept: () => kept.length,
    back() {
      client.status = 'ready';
      const now = kept;
      kept = [];
      now.forEach((start) => start());
    },
    defineCommand() {},
    rateLimit(key: string, ttl: number, _max: number, _c: boolean, _e: boolean, done: (e: null, r: number[]) => void) {
      void run(() => {
        counts.set(key, (counts.get(key) ?? 0) + 1);
        return [counts.get(key)!, ttl];
      }).then((result) => done(null, result));
    },
    get: (key: string) => run(() => data.get(key) ?? null),
    setex: (key: string, _ttl: number, value: string) => run(() => data.set(key, value)),
    del: (key: string) => run(() => Number(data.delete(key))),
    scan: (_c: string, _m: string, pattern: string) =>
      run(() => ['0', [...data.keys()].filter((key) => key.startsWith(pattern.replace('*', '')))]),
    unlink: (...keys: string[]) => run(() => keys.forEach((key) => data.delete(key))),
  };
  return client;
});
vi.mock('../../queue/connection.js', () => ({ getConnection: () => redis, isRedisAvailable: () => true }));
vi.mock('../../config/index.js', () => ({ config: { CACHE_ENABLED: true, CACHE_TTL: 60 } }));

// The setup of the suite has loaded the cache already, with the real client.
vi.resetModules();
const { CacheManager } = await import('../../utils/cache.js');
const { createRouteRateLimitStore } = await import('../../utils/rate-limit-store.js');

const quick = async <T>(work: Promise<T>): Promise<T> => {
  const started = Date.now();
  const result = await work;
  expect(Date.now() - started).toBeLessThan(400);
  return result;
};

beforeEach(() => {
  redis.back();
  redis.data.clear();
});

describe('without Redis', () => {
  it('requests are answered without being counted, and counted again once it is back', async () => {
    const app = Fastify();
    await app.register(rateLimit, { max: 2, timeWindow: 60_000, store: createRouteRateLimitStore(redis as any).Store });
    app.get('/health', async () => 'ok');
    const get = async () => (await app.inject('/health')).statusCode;

    redis.status = 'reconnecting';
    for (let i = 0; i < 4; i++) expect(await quick(get())).toBe(200);
    // Trying again: still nobody waits for it.
    redis.status = 'connecting';
    expect(await quick(get())).toBe(200);
    expect(redis.kept()).toBe(0);

    redis.back();
    expect([await get(), await get(), await get()]).toEqual([200, 200, 429]);
    await app.close();
  });

  it('the first request that gets no answer waits shortly, the next ones do not', async () => {
    redis.status = 'connecting';
    expect(await CacheManager.get('a')).toBeNull();
    expect(await quick(CacheManager.get('a'))).toBeNull();
  });

  it('nothing is cached or found in the cache', async () => {
    await CacheManager.set('a', 1);
    redis.status = 'reconnecting';
    expect(await quick(CacheManager.get('a'))).toBeNull();
    await quick(CacheManager.set('b', 2));
    redis.back();
    expect(await CacheManager.get('a')).toBe(1);
    expect(await CacheManager.get('b')).toBeNull();
  });

  it('a revoked session is not found again when it is back', async () => {
    await CacheManager.set(CacheManager.sessionKey('t'), { id: 'u' });
    redis.status = 'reconnecting';
    await quick(CacheManager.invalidateSession('t'));
    redis.back();
    expect(await CacheManager.get(CacheManager.sessionKey('t'))).toBeNull();
  });

  it('changed settings are read anew when it is back, and a pattern is kept once', async () => {
    await CacheManager.set(CacheManager.settingsKey('auth.mode'), { v: 'none' });
    redis.status = 'reconnecting';
    for (let i = 0; i < 5; i++) await quick(CacheManager.invalidateSettings());
    expect(redis.kept()).toBe(1);
    redis.back();
    await expect.poll(() => redis.data.size).toBe(0);
  });
});
