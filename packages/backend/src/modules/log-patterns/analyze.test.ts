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

/** A period read from time windows: `hits` of each message go to the strata `at` gives. */
function windowed(spec: [message: string, n: number, stratum?: (i: number) => number][], from = 10 * HOUR): PatternPeriod {
  let id = 0;
  const logs = spec.flatMap(([message, n, stratum = (i) => i % 200]) =>
    Array.from({ length: n }, (_, i) => ({
      id: `${String((id * 7919) % 100_003).padStart(6, '0')}-${id++}`,
      time: from + Math.floor(((stratum(i) + 0.5) * HOUR) / 200),
      service: 'api',
      level: 'info',
      message: message.replace('#', String(i)),
    })),
  );
  return {
    logs,
    total: logs.length * 100,
    exact: false,
    totalEstimated: false,
    from,
    to: from + HOUR - 1,
    windows: { strata: 200, coverage: 0.01, matched: logs.length },
  };
}

describe('analyzePatterns on logs read from time windows', () => {
  const change = (result: ReturnType<typeof run>, start: string) =>
    result.patterns.find((p) => p.template.startsWith(start))?.change;

  it('says so, and never calls a pattern new or gone', () => {
    const current = windowed([['tick #', 2000], ['payment # rejected', 300]]);
    const previous = windowed([['tick #', 2000], ['cron # skipped', 300]], 9 * HOUR);
    const result = run(current, previous);
    expect(result.windowed).toBe(true);
    expect(result.comparison).toMatchObject({ status: 'ok', windowed: true });
    expect(change(result, 'payment')).toBeUndefined();
    expect(result.patterns.some((p) => p.template.startsWith('cron'))).toBe(false);
    expect(result.patterns.every((p) => p.change?.kind !== 'new' && p.change?.kind !== 'gone')).toBe(true);
  });

  it('labels a pattern spread over the windows', () => {
    const current = windowed([['tick #', 2000], ['timeout #', 900]]);
    const previous = windowed([['tick #', 2000], ['timeout #', 200]], 9 * HOUR);
    const result = run(current, previous);
    expect(change(result, 'tick')).toEqual({ kind: 'steady', ratio: 1 });
    expect(change(result, 'timeout')).toEqual({ kind: 'up', ratio: 4.5 });
  });

  it('labels nothing that a burst in a few windows could explain', () => {
    const current = windowed([['tick #', 2000], ['refused #', 900, (i) => i % 3]]);
    const previous = windowed([['tick #', 2000], ['refused #', 100, () => 7]], 9 * HOUR);
    expect(change(run(current, previous), 'refused')).toBeUndefined();
    // A steady pattern plus one burst in one window.
    const burst = windowed([['tick #', 2000, (i) => (i < 1200 ? 5 : i % 200)]]);
    expect(change(run(burst, previous), 'tick')).toBeUndefined();
  });
});

describe('analyzePatterns, comparisons it must not get wrong', () => {
  it('compares nothing with a period only covered in part', () => {
    const current = period([['tick #', 1200]]);
    const previous = period([['tick #', 300]], { partial: true }, 9 * HOUR);
    const result = run(current, previous);
    expect(result.comparison!.status).toBe('not_enough_data');
    expect(result.patterns[0].change).toBeUndefined();
  });

  it('shows what stopped when nothing is logged now', () => {
    const result = run(period([]), period([['tick #', 30], ['job # done', 2]], {}, 9 * HOUR));
    expect(result.comparison!.status).toBe('ok');
    expect(result.patterns.map((p) => [p.template, p.count, p.previousCount, p.change?.kind])).toEqual([
      ['tick <num>', 0, 30, 'gone'],
      ['job <num> done', 0, 2, 'gone'],
    ]);
    // Too little before to call anything gone: still listed.
    const few = run(period([]), period([['tick #', 3]], {}, 9 * HOUR));
    expect(few.patterns).toHaveLength(1);
    expect(few.patterns[0].change).toBeUndefined();
  });

  it('says a search is approximate when it finds any other sampled log of the service', () => {
    const current = period([
      ['load # done', 30],
      ['load balancer all done', 3],
    ]);
    // The other pattern is past the limit, so it is in Other: still checked.
    const [first] = analyzePatterns({ current, engine: 'timescale' }, { maxPatterns: 1 }).patterns;
    expect(first).toMatchObject({ regex: '^load .* done$', approximate: true });
    // And one only the comparison period holds.
    const now = period([['load # done', 30]]);
    const before = period([['load balancer all done', 30]], {}, 9 * HOUR);
    expect(run(now, before).patterns.find((p) => p.template === 'load <num> done')!.approximate).toBe(true);
  });
});
