import { describe, expect, it } from 'vitest';
import { analyzePatterns } from './analyze.js';
import type { PatternLog, PatternPeriod } from './types.js';

const HOUR = 3_600_000;

/** `n` logs of each message, spread over the hour that starts at `from`. */
function period(
  spec: [message: string, n: number, extra?: Partial<PatternLog>][],
  extra: Partial<PatternPeriod> = {},
  from = 10 * HOUR,
): PatternPeriod {
  let id = 0;
  const logs = spec.flatMap(([message, n, log]) =>
    Array.from({ length: n }, (_, i) => ({
      id: `${String((id * 7919) % 100_003).padStart(6, '0')}-${id++}`,
      time: from + Math.floor((i * HOUR) / n),
      service: 'api',
      level: 'info',
      message: message.replace('#', String(i)),
      ...log,
    })),
  );
  return { logs, total: logs.length, exact: true, totalEstimated: false, from, to: from + HOUR - 1, ...extra };
}

const run = (current: PatternPeriod, previous?: PatternPeriod) =>
  analyzePatterns({ current, previous, engine: 'timescale' });

describe('analyzePatterns', () => {
  it('counts patterns, levels and examples, largest first', () => {
    const result = run(period([
      ['GET /api/users/# 200 12ms', 60],
      ['Connection to 10.0.0.# timed out after 30ms', 30, { level: 'error', service: 'worker' }],
      ['Cache warmed', 10],
    ]));
    expect(result).toMatchObject({ sampled: 100, total: 100, exact: true, truncated: false, other: null });
    expect(result.patterns.map((p) => [p.template, p.service, p.count, p.share])).toEqual([
      ['GET /api/users/<num> <num> <num>ms', 'api', 60, 0.6],
      ['Connection to <ip> timed out after <num>ms', 'worker', 30, 0.3],
      ['Cache warmed', 'api', 10, 0.1],
    ]);
    const [first, second] = result.patterns;
    expect(second.levels).toEqual({ error: 30 });
    expect(first.examples).toHaveLength(3);
    expect(first.trend).toHaveLength(24);
    expect(first.trend.reduce((a, b) => a + b, 0)).toBe(60);
    expect(first.query).toContain('service:api ~("');
    expect(first.change).toBeUndefined();
    expect(result.comparison).toBeUndefined();
  });

  it('gives the same result whatever the order of the logs', () => {
    const current = period([['user # logged in', 40], ['user # logged out', 25], ['job # failed: disk full', 9]]);
    const again = { ...current, logs: [...current.logs].reverse() };
    expect(run(again)).toEqual(run(current));
  });

  it('scales the sample to the total of the period', () => {
    const result = run(period([['alpha #', 30], ['bravo #', 10]], { total: 4_000_000, exact: false }));
    expect(result.patterns.map((p) => p.count)).toEqual([3_000_000, 1_000_000]);
    expect(result.patterns[0].sampled).toBe(30);
    expect(result).toMatchObject({ total: 4_000_000, exact: false });
  });

  it('puts what does not fit in the pattern limit in Other', () => {
    const current = period([['alpha', 5], ['bravo', 3], ['charlie', 2]]);
    const result = analyzePatterns({ current, engine: 'timescale' }, { maxPatterns: 2 });
    expect(result.patterns.map((p) => p.template)).toEqual(['alpha', 'bravo']);
    expect(result.other).toEqual({ count: 2, share: 0.2 });
  });

  it('stops at the time budget and says so', () => {
    const current = period([['alpha #', 3000]]);
    const result = analyzePatterns({ current, previous: period([['alpha #', 100]]), engine: 'timescale' }, { budgetMs: 0 });
    expect(result.truncated).toBe(true);
    expect(result.other!.count).toBeGreaterThan(0);
    expect(result.patterns.reduce((sum, p) => sum + p.count, 0) + result.other!.count).toBe(3000);
    expect(result.comparison!.status).toBe('incomplete');
    expect(result.patterns.every((p) => p.change === undefined)).toBe(true);
  });

  it('marks new, gone, growing, falling and steady patterns', () => {
    const current = period([
      ['payment # rejected', 40],
      ['timeout after #ms', 88],
      ['retry # scheduled', 10],
      ['heartbeat # ok', 500],
    ]);
    const previous = period([
      ['cron # skipped', 40],
      ['timeout after #ms', 20],
      ['retry # scheduled', 60],
      ['heartbeat # ok', 560],
    ], {}, 9 * HOUR);
    const result = run(current, previous);
    const change = Object.fromEntries(result.patterns.map((p) => [p.template, [p.change?.kind, p.change?.ratio]]));
    expect(change['payment <num> rejected']).toEqual(['new', null]);
    expect(change['cron <num> skipped']).toEqual(['gone', null]);
    expect(change['timeout after <num>ms']).toEqual(['up', 4.4]);
    expect(change['retry <num> scheduled']![0]).toBe('down');
    expect(change['heartbeat <num> ok']![0]).toBe('steady');
    expect(change['heartbeat <num> ok']![1]).toBeCloseTo(500 / 560, 2);
    const gone = result.patterns.find((p) => p.template === 'cron <num> skipped')!;
    expect(gone).toMatchObject({ count: 0, sampled: 0, previousCount: 40 });
    expect(result.comparison).toMatchObject({ status: 'ok', sampled: 680, total: 680 });
  });

  it('compares rates, so periods of different length compare fairly', () => {
    const current = period([['tick #', 100]]);
    const previous = period([['tick #', 400]], { from: 0, to: 4 * HOUR - 1 }, 0);
    expect(run(current, previous).patterns[0].change).toEqual({ kind: 'steady', ratio: 1 });
  });

  it('allows for periods sampled at different rates', () => {
    // 1% of the current period sampled, all of the previous one: same volume.
    const current = period([['tick #', 1000]], { total: 100_000, exact: false });
    const previous = period([['tick #', 100_000]]);
    expect(run(current, previous).patterns[0].change).toEqual({ kind: 'steady', ratio: 1 });
  });

  it('does not call new a pattern the comparison sample was too small to see', () => {
    const current = period([['rare # thing', 6], ['tick #', 994]], { total: 1000 });
    const previous = period([['tick #', 1000]], { total: 1_000_000, exact: false }, 9 * HOUR);
    const rare = run(current, previous).patterns.find((p) => p.template.startsWith('rare'))!;
    expect(rare.change).toBeUndefined();
  });

  it('says nothing with little data', () => {
    const three = period([['boom #', 3]]);
    const result = run(three, period([['boom #', 1]], {}, 9 * HOUR));
    expect(result.patterns[0]).toMatchObject({ count: 3 });
    expect(result.patterns[0].change).toBeUndefined();
    expect(result.comparison!.status).toBe('not_enough_data');

    const few = run(period([['tick #', 100], ['boom #', 3]]), period([['tick #', 100], ['boom #', 1]], {}, 9 * HOUR));
    expect(few.patterns.find((p) => p.template.startsWith('boom'))!.change).toBeUndefined();

    expect(run(period([['tick #', 100]]), period([])).patterns[0].change).toBeUndefined();
  });

  it('works on an empty period', () => {
    expect(run(period([]))).toMatchObject({ patterns: [], other: null, total: 0, sampled: 0 });
  });
});
