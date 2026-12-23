// Sign-in while Redis is away: a client that queues commands until it is back.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const redis = vi.hoisted(() => {
  const never = () => new Promise<never>(() => {});
  return {
    status: 'ready',
    get: vi.fn(never),
    incr: vi.fn(never),
    pexpire: vi.fn(never),
    set: vi.fn(never),
    pttl: vi.fn(never),
    del: vi.fn(never),
  };
});
vi.mock('../../../queue/connection.js', () => ({ getConnection: () => redis }));

import { limitSignIn } from '../../../modules/auth/login-throttle.js';
import { REDIS_WAIT_MS } from '../../../utils/redis-ask.js';

const wrong = new Error('wrong');
const attempt = (right: boolean) =>
  limitSignIn({ account: 'a@x.io', ip: '1.1.1.1', isWrong: (e) => e === wrong }, async () => {
    if (!right) throw wrong;
    return 'in';
  }).catch((error) => error);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});
afterEach(() => vi.useRealTimers());

describe('failed sign-in counters without Redis', () => {
  it.each([true, false])('answer within a few short waits when nothing replies (right: %s)', async (right) => {
    redis.status = 'ready';
    let answer: unknown;
    void attempt(right).then((value) => (answer = value));
    await vi.advanceTimersByTimeAsync(REDIS_WAIT_MS * 6);
    expect(answer).toBe(right ? 'in' : wrong);
  });

  it('ask nothing and wait for nothing while the client reconnects', async () => {
    redis.status = 'reconnecting';
    await expect(attempt(true)).resolves.toBe('in');
    await expect(attempt(false)).resolves.toBe(wrong);
    expect(redis.get).not.toHaveBeenCalled();
    expect(redis.incr).not.toHaveBeenCalled();
  });
});
