import { describe, expect, it } from 'vitest';
import { PatternsBusyError, runPatterns } from './run.js';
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
    60_000,
  );

  it('rejects when the thread does not come back in time', async () => {
    await expect(runPatterns({ current: period, engine: 'timescale' }, { hardLimitMs: 1 })).rejects.toMatchObject({
      name: 'PatternsBusyError',
      statusCode: 503,
    });
  });

  it('turns away a search when too many are waiting', async () => {
    const small: PatternPeriod = { ...period, logs: period.logs.slice(0, 1), total: 1 };
    const all = Array.from({ length: 23 }, () => runPatterns({ current: small, engine: 'timescale' }));
    const outcomes = await Promise.allSettled(all);
    const refused = outcomes.filter((o) => o.status === 'rejected');
    // 2 run and 20 wait.
    expect(refused).toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toBeInstanceOf(PatternsBusyError);
    expect((refused[0] as PromiseRejectedResult).reason.statusCode).toBe(429);
  }, 60_000);
});
