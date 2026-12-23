/**
 * Asking Redis without depending on it. The client keeps commands until it is
 * connected again, so whoever waits for an answer waits as long as Redis is away.
 */
import type { getConnection } from '../queue/connection.js';

type Redis = NonNullable<ReturnType<typeof getConnection>>;

/** How long a request waits for Redis before it goes on without it. */
export const REDIS_WAIT_MS = 500;

/** Clients that lost Redis and are not ready again: one wait is enough for all. */
const lost = new WeakSet<Redis>();

function isAway(redis: Redis): boolean {
  if (redis.status === 'ready') {
    lost.delete(redis);
    return false;
  }
  if (redis.status === 'reconnecting' || redis.status === 'close' || redis.status === 'end') lost.add(redis);
  return lost.has(redis);
}

async function shortly<T>(redis: Redis, answer: Promise<T>, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      lost.add(redis);
      resolve(fallback);
    }, REDIS_WAIT_MS);
  });
  try {
    return await Promise.race([answer.catch(() => fallback), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The answer, or `fallback` when Redis is away, fails or takes too long. Nothing is sent while it is away. */
export async function ask<T>(redis: Redis, command: () => Promise<T>, fallback: T): Promise<T> {
  return isAway(redis) ? fallback : shortly(redis, command(), fallback);
}

/**
 * For what must reach Redis sooner or later: sent also while it is away, when
 * the client keeps it and sends it before anything newer. Only the wait is short.
 */
export async function tell<T>(redis: Redis, command: () => Promise<T>, fallback: T): Promise<T> {
  const away = isAway(redis);
  const answer = command().catch(() => fallback);
  return away ? fallback : shortly(redis, answer, fallback);
}
