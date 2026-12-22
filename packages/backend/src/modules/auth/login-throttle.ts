/**
 * What failed sign-ins cost the next ones.
 *
 * - One account from one address: after FREE_FAILURES the wait doubles, up to
 *   MAX_WAIT_MS. A successful sign-in clears it.
 * - One account over all addresses: after ACCOUNT_FAILURES in a window every
 *   answer for it takes SLOW_MS more, and its owner is told. Nobody is refused
 *   for what came from elsewhere, so a person cannot be locked out.
 *
 * An account is whatever name was typed, existing or not: both behave alike.
 * The counters live where the rate limits do: Redis, or this process.
 */

import { createHash } from 'node:crypto';
import { getConnection } from '../../queue/connection.js';

export const FREE_FAILURES = 5;
export const FIRST_WAIT_MS = 15_000;
export const MAX_WAIT_MS = 15 * 60_000;
export const ACCOUNT_FAILURES = 20;
export const ACCOUNT_WINDOW_MS = 15 * 60_000;
export const SLOW_MS = 2_000;
/** Slowed answers one address can have open at a time. */
export const MAX_WAITING_PER_ADDRESS = 3;
/** How long the failures of one address are remembered after the last one. */
const PAIR_MEMORY_MS = 60 * 60_000;
export const NOTICE_EVERY_MS = 24 * 60 * 60_000;
const MAX_LOCAL_ENTRIES = 50_000;

export class TooManySignInsError extends Error {
  readonly statusCode = 429;
  constructor(readonly retryAfterSeconds: number) {
    super(`Too many failed sign-in attempts. Try again in ${retryAfterSeconds} seconds.`);
    this.name = 'TooManySignInsError';
  }
}

const local = new Map<string, { value: number; until: number }>();

function localEntry(key: string) {
  const entry = local.get(key);
  if (entry && entry.until <= Date.now()) {
    local.delete(key);
    return undefined;
  }
  return entry;
}

function localSet(key: string, value: number, ttlMs: number): void {
  local.delete(key);
  if (local.size >= MAX_LOCAL_ENTRIES) local.delete(local.keys().next().value!);
  local.set(key, { value, until: Date.now() + ttlMs });
}

/** How long a sign-in waits for Redis before it goes on without it. */
export const REDIS_WAIT_MS = 500;

type Redis = NonNullable<ReturnType<typeof getConnection>>;

/**
 * The client keeps commands until it is connected again: nothing is asked of
 * it while it is not, and an answer that does not come is not waited for.
 */
async function ask<T>(redis: Redis, command: () => Promise<T>, fallback: T): Promise<T> {
  if (redis.status === 'reconnecting' || redis.status === 'close' || redis.status === 'end') return fallback;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(resolve, REDIS_WAIT_MS, fallback);
  });
  try {
    return await Promise.race([command().catch(() => fallback), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A counter store that cannot be reached counts nothing: sign-in goes on. */
const counters = {
  async get(key: string): Promise<number> {
    const redis = getConnection();
    if (!redis) return localEntry(key)?.value ?? 0;
    return Number(await ask(redis, () => redis.get(key), null)) || 0;
  },
  /** `slide` starts the time again at every count, else it runs from the first. */
  async add(key: string, ttlMs: number, slide: boolean): Promise<number> {
    const redis = getConnection();
    if (!redis) {
      const entry = localEntry(key);
      const value = (entry?.value ?? 0) + 1;
      localSet(key, value, entry && !slide ? entry.until - Date.now() : ttlMs);
      return value;
    }
    return ask(redis, async () => {
      const value = await redis.incr(key);
      if (slide || value === 1) await redis.pexpire(key, ttlMs);
      return value;
    }, 0);
  },
  async set(key: string, ttlMs: number): Promise<void> {
    const redis = getConnection();
    if (!redis) return localSet(key, 1, ttlMs);
    await ask(redis, () => redis.set(key, '1', 'PX', ttlMs), null);
  },
  async leftMs(key: string): Promise<number> {
    const redis = getConnection();
    if (!redis) return Math.max(0, (localEntry(key)?.until ?? 0) - Date.now());
    return Math.max(0, await ask(redis, () => redis.pttl(key), 0));
  },
  async remove(...keys: string[]): Promise<void> {
    const redis = getConnection();
    if (!redis) return keys.forEach((key) => local.delete(key));
    await ask(redis, () => redis.del(...keys), 0);
  },
};

const inFlight = new Map<string, number>();
const waiting = new Map<string, number>();

const enter = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);
const leave = (map: Map<string, number>, key: string) => {
  const left = (map.get(key) ?? 1) - 1;
  if (left > 0) map.set(key, left);
  else map.delete(key);
};

export interface SignInAttempt {
  /** The name as typed. */
  account: string;
  ip: string;
  /** Whether what `run` threw means wrong credentials. */
  isWrong: (error: unknown) => boolean;
  /** Called once a day at most, without being waited for. */
  onManyFailures?: () => Promise<void>;
}

export async function limitSignIn<T>(
  { account, ip, isWrong, onManyFailures }: SignInAttempt,
  run: () => Promise<T>
): Promise<T> {
  const who = createHash('sha256').update(account.toLowerCase().trim()).digest('hex').slice(0, 32);
  const failuresKey = `signin:fail:${who}:${ip}`;
  const waitKey = `signin:wait:${who}:${ip}`;
  const accountKey = `signin:account:${who}`;
  const pair = `${who}:${ip}`;

  const left = await counters.leftMs(waitKey);
  if (left > 0) throw new TooManySignInsError(Math.ceil(left / 1000));
  // Attempts sent together must not all pass before the first one is counted.
  const failures = await counters.get(failuresKey);
  if ((inFlight.get(pair) ?? 0) >= Math.max(1, FREE_FAILURES - failures)) throw new TooManySignInsError(1);
  enter(inFlight, pair);

  try {
    const slowed = (await counters.get(accountKey)) >= ACCOUNT_FAILURES;
    if (slowed) {
      if ((waiting.get(ip) ?? 0) >= MAX_WAITING_PER_ADDRESS) throw new TooManySignInsError(SLOW_MS / 1000);
      enter(waiting, ip);
    }
    try {
      if (slowed) await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
      const result = await run();
      await counters.remove(failuresKey, waitKey);
      return result;
    } catch (error) {
      if (isWrong(error)) {
        const mine = await counters.add(failuresKey, PAIR_MEMORY_MS, true);
        if (mine >= FREE_FAILURES) {
          await counters.set(waitKey, Math.min(FIRST_WAIT_MS * 2 ** Math.min(mine - FREE_FAILURES, 20), MAX_WAIT_MS));
        }
        const everyone = await counters.add(accountKey, ACCOUNT_WINDOW_MS, false);
        const noticeKey = `signin:notice:${who}`;
        if (everyone >= ACCOUNT_FAILURES && onManyFailures && (await counters.leftMs(noticeKey)) === 0) {
          await counters.set(noticeKey, NOTICE_EVERY_MS);
          void onManyFailures().catch((err) => console.error('[Auth] Could not send the sign-in notice:', err));
        }
      }
      throw error;
    } finally {
      if (slowed) leave(waiting, ip);
    }
  } finally {
    leave(inFlight, pair);
  }
}

/** @internal For tests. */
export function __resetSignInLimits(): void {
  local.clear();
  inFlight.clear();
  waiting.clear();
}
