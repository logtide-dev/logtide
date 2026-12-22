import { describe, expect, it } from 'vitest';
import { PatternsBusyError, PatternsCancelledError, runPatterns, withPatternSlot } from './run.js';
import type { PatternPeriod } from './types.js';

const period: PatternPeriod = {
  logs: Array.from({ length: 20_000 }, (_, i) => ({
    id: String((i * 7919) % 100_003).padStart(6, '0') + '-' + i,
    time: i,
    service: `svc-${i % 5}`,
    level: 'info',
    message: `user ${i} opened /api/orders/${i} from 10.0.${i % 200}.${i % 250} in ${i % 900}ms ${'detail '.repeat(20)}`,
  })),
  total: 20_000,
  exact: true,
  totalEstimated: false,
  from: 0,
  to: 19_999,
};

describe('runPatterns', () => {
  it('groups 20,000 logs on another thread within 5 seconds while the main one keeps going', async () => {
    let ticks = 0;
    const interval = setInterval(() => ticks++, 10);
    const started = performance.now();
    const result = await runPatterns({ current: period, engine: 'timescale' });
    const ms = performance.now() - started;
    clearInterval(interval);
    process.stdout.write(`[patterns] 20,000 logs in ${Math.round(ms)} ms, ${ticks} ticks\n`);
    expect(result.truncated).toBe(false);
    expect(result.patterns).toHaveLength(5);
    expect(ms).toBeLessThan(5_000);
    expect(ticks).toBeGreaterThan(ms / 40);
  }, 30_000);

  it.each(['timescale', 'clickhouse', 'mongodb'] as const)(
    'writes the searches of 500 long patterns within the budget on %s',
    // Timed: on a machine busy with other things one try can run out of time.
    { timeout: 60_000, retry: 2 },
    async (engine) => {
      const word = (n: number) => [...String(n).padStart(3, '0')].map((d) => 'abcdefghij'[Number(d)]).join('');
      const logs = Array.from({ length: 20_000 }, (_, i) => {
        const k = word(i % 500);
        return {
          ...period.logs[i],
          service: 'api',
          message: `${k} handler ${k}x failed for request ${i} against upstream ${k}y after ${i % 90}ms with status ${i % 7} and code ${k}z while retrying the operation ${i}`,
        };
      });
      const started = performance.now();
      const result = await runPatterns({ current: { ...period, logs }, engine });
      const ms = Math.round(performance.now() - started);
      expect(result.patterns).toHaveLength(500);
      // Every one checked as a regex, none left to a text search for lack of time.
      expect(result.patterns.every((p) => p.regex !== '')).toBe(true);
      process.stdout.write(`[patterns] 500 searches on ${engine}: ${ms} ms\n`);
      expect(ms).toBeLessThan(5_000);
    },
  );

  it('rejects when the thread does not come back in time', async () => {
    await expect(runPatterns({ current: period, engine: 'timescale' }, { hardLimitMs: 1 })).rejects.toMatchObject({
      name: 'PatternsBusyError',
      statusCode: 503,
    });
  });

  const gate = () => {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
  };

  it('runs two searches at once, lets four wait and turns the next away before it reads anything', async () => {
    const hold = gate();
    let started = 0;
    const work = async () => {
      started++;
      await hold.promise;
    };
    const taken = Array.from({ length: 6 }, (_, i) => withPatternSlot({ owner: `org-${i}` }, work));
    await expect(withPatternSlot({ owner: 'org-x' }, work)).rejects.toMatchObject({ statusCode: 429 });
    expect(started).toBe(2);
    hold.open();
    await Promise.all(taken);
    expect(started).toBe(6);
  });

  it('keeps one organization from taking every place', async () => {
    const hold = gate();
    const work = () => hold.promise;
    const taken = Array.from({ length: 3 }, () => withPatternSlot({ owner: 'loud' }, work));
    await expect(withPatternSlot({ owner: 'loud' }, work)).rejects.toBeInstanceOf(PatternsBusyError);
    const other = withPatternSlot({ owner: 'quiet' }, work);
    hold.open();
    await Promise.all([...taken, other]);
  });

  it('forgets a waiting search whose client left, and one that left before', async () => {
    const hold = gate();
    const running = [1, 2].map((i) => withPatternSlot({ owner: `r${i}` }, () => hold.promise));
    const leaving = new AbortController();
    let ran = false;
    const waiting = withPatternSlot({ owner: 'gone', signal: leaving.signal }, async () => {
      ran = true;
    });
    leaving.abort();
    await expect(waiting).rejects.toBeInstanceOf(PatternsCancelledError);
    await expect(withPatternSlot({ owner: 'gone', signal: leaving.signal }, async () => {})).rejects.toBeInstanceOf(
      PatternsCancelledError,
    );
    hold.open();
    await Promise.all(running);
    expect(ran).toBe(false);
    await withPatternSlot({ owner: 'after' }, async () => {});
  });

  it('stops the grouping thread when the client leaves', async () => {
    const leaving = new AbortController();
    const grouping = runPatterns({ current: period, engine: 'timescale' }, { signal: leaving.signal });
    setTimeout(() => leaving.abort(), 5);
    await expect(grouping).rejects.toBeInstanceOf(PatternsCancelledError);
  });
});
