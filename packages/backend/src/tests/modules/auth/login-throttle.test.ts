import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Counters in the process, as without Redis.
vi.mock('../../../queue/connection.js', () => ({ getConnection: () => null }));

import {
  limitSignIn,
  TooManySignInsError,
  __resetSignInLimits,
  FIRST_WAIT_MS,
  MAX_WAIT_MS,
  SLOW_MS,
} from '../../../modules/auth/login-throttle.js';

const wrong = new Error('wrong');
const notice = vi.fn(async () => {});

function attempt(account: string, ip: string, right = false) {
  return limitSignIn({ account, ip, isWrong: (e) => e === wrong, onManyFailures: notice }, async () => {
    if (!right) throw wrong;
    return 'in';
  });
}
/** How long the answer took, and what it was. */
async function timed(promise: Promise<unknown>): Promise<{ ms: number; answer: unknown }> {
  const start = Date.now();
  const settled = promise.then((value) => value, (error) => error);
  await vi.advanceTimersByTimeAsync(SLOW_MS);
  const answer = await settled;
  return { ms: Date.now() - start, answer };
}
const fail = async (account: string, ip: string, times: number) => {
  for (let i = 0; i < times; i++) await expect(attempt(account, ip)).rejects.toBe(wrong);
};
/** Failures from many addresses, none of which fails often enough to wait. */
const failFromEverywhere = async (account: string) => {
  for (let i = 0; i < 5; i++) await fail(account, `10.0.0.${i}`, 4);
};

beforeEach(() => {
  vi.useFakeTimers();
  __resetSignInLimits();
  notice.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('failed sign-ins from one address', () => {
  it('cost nothing up to the fifth', async () => {
    await fail('a@x.io', '1.1.1.1', 4);
    await expect(attempt('a@x.io', '1.1.1.1', true)).resolves.toBe('in');
  });

  it('then make it wait, twice as long each time, up to a quarter of an hour', async () => {
    await fail('a@x.io', '1.1.1.1', 5);
    for (let wait = FIRST_WAIT_MS, n = 0; n < 9; n++, wait = Math.min(wait * 2, MAX_WAIT_MS)) {
      const refused = await attempt('a@x.io', '1.1.1.1', true).catch((e) => e);
      expect(refused).toBeInstanceOf(TooManySignInsError);
      expect(refused.retryAfterSeconds).toBe(wait / 1000);
      vi.advanceTimersByTime(wait);
      await fail('a@x.io', '1.1.1.1', 1);
    }
  });

  it('are forgotten by a right password, and never touch another address', async () => {
    await fail('a@x.io', '1.1.1.1', 5);
    await expect(attempt('a@x.io', '2.2.2.2', true)).resolves.toBe('in');
    vi.advanceTimersByTime(FIRST_WAIT_MS);
    await expect(attempt('A@x.io ', '1.1.1.1', true)).resolves.toBe('in');
    await fail('a@x.io', '1.1.1.1', 4);
  });

  it('cannot be outrun by sending them together', async () => {
    const answers = await Promise.all(Array.from({ length: 30 }, () => attempt('a@x.io', '1.1.1.1').catch((e) => e)));
    expect(answers.filter((a) => a === wrong)).toHaveLength(5);
  });
});

describe('failed sign-ins to one account from everywhere', () => {
  it('slow every answer for it by two seconds, refuse nobody and tell the owner once', async () => {
    await failFromEverywhere('a@x.io');
    expect(notice).toHaveBeenCalledTimes(1);

    expect(await timed(attempt('a@x.io', '2.2.2.2', true))).toEqual({ ms: SLOW_MS, answer: 'in' });
    expect(await timed(attempt('a@x.io', '3.3.3.3'))).toEqual({ ms: SLOW_MS, answer: wrong });
    expect(notice).toHaveBeenCalledTimes(1);
    await expect(attempt('other@x.io', '3.3.3.3', true)).resolves.toBe('in');
  });

  it('keep at most three slowed answers open for one address', async () => {
    for (const account of ['a@x.io', 'b@x.io', 'c@x.io', 'd@x.io']) await failFromEverywhere(account);
    const open = ['a@x.io', 'b@x.io', 'c@x.io'].map((account) => attempt(account, '9.9.9.9', true));
    await expect(attempt('d@x.io', '9.9.9.9', true)).rejects.toBeInstanceOf(TooManySignInsError);
    const elsewhere = attempt('d@x.io', '8.8.8.8', true);
    await vi.advanceTimersByTimeAsync(SLOW_MS);
    await expect(Promise.all([...open, elsewhere])).resolves.toEqual(['in', 'in', 'in', 'in']);
  });
});
