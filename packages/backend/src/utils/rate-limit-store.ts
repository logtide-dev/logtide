/**
 * The stores of @fastify/rate-limit, remembering the one it makes for each
 * route: what answers outside HTTP (OTLP over gRPC) counts on the same one, so
 * a key has one limit whatever way it sends.
 */
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const LocalStore = require('@fastify/rate-limit/store/LocalStore.js');
const RedisStore = require('@fastify/rate-limit/store/RedisStore.js');

export interface RateLimitStore {
  incr(
    key: string,
    callback: (error: Error | null, result?: { current: number; ttl: number }) => void,
    timeWindow: number,
    max: number
  ): void;
  child(options: any): RateLimitStore;
}

export function createRouteRateLimitStore(redis?: unknown) {
  const routes = new Map<string, RateLimitStore>();

  const track = (inner: RateLimitStore): RateLimitStore => ({
    incr: inner.incr.bind(inner),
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
