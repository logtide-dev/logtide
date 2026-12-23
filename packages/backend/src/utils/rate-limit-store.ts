/**
 * The stores of @fastify/rate-limit, remembering the one it makes for each
 * route: what answers outside HTTP (OTLP over gRPC) counts on the same one, so
 * a key has one limit whatever way it sends. While Redis is away nothing is
 * counted and nobody is refused.
 */
import { createRequire } from 'module';
import type { getConnection } from '../queue/connection.js';
import { ask } from './redis-ask.js';

const require = createRequire(import.meta.url);
const LocalStore = require('@fastify/rate-limit/store/LocalStore.js');
const RedisStore = require('@fastify/rate-limit/store/RedisStore.js');

interface Count {
  current: number;
  ttl: number;
}

export interface RateLimitStore {
  incr(
    key: string,
    callback: (error: Error | null, result?: Count) => void,
    timeWindow: number,
    max: number
  ): void;
  child(options: any): RateLimitStore;
}

export function createRouteRateLimitStore(redis?: ReturnType<typeof getConnection>) {
  const routes = new Map<string, RateLimitStore>();

  const track = (inner: RateLimitStore): RateLimitStore => ({
    incr(key, callback, timeWindow, max) {
      if (!redis) return inner.incr(key, callback, timeWindow, max);
      const count = () =>
        new Promise<Count>((resolve, reject) => {
          inner.incr(key, (error, result) => (error ? reject(error) : resolve(result!)), timeWindow, max);
        });
      void ask(redis, count, { current: 0, ttl: timeWindow }).then((result) => callback(null, result));
    },
    child(options) {
      const child = inner.child(options);
      routes.set(`${options.routeInfo.method} ${options.routeInfo.url}`, child);
      return track(child);
    },
  });

  return {
    /** For the `store` option of the plugin, which calls it with `new`. */
    Store: function RouteStore(params: { continueExceeding?: boolean; exponentialBackoff?: boolean; cache?: number }) {
      return track(
        redis
          ? new RedisStore(params.continueExceeding, params.exponentialBackoff, redis)
          : new LocalStore(params.continueExceeding, params.exponentialBackoff, params.cache)
      );
    } as any,
    route: (method: string, url: string) => routes.get(`${method} ${url}`),
  };
}
