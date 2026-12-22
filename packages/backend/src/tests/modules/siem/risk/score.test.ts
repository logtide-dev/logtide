import { describe, it, expect } from 'vitest';
import type { Severity } from '@logtide/shared';
import { scoreAt, opensNow, thresholdFor, OPEN_THRESHOLD } from '../../../../modules/siem/risk/score.js';
import type { ScoredDetection } from '../../../../modules/siem/risk/types.js';

const HOUR = 3_600_000;
const T0 = Date.parse('2026-03-02T00:00:00Z');
const at = (hours: number) => new Date(T0 + hours * HOUR);

let seq = 0;
function det(hours: number, severity: Severity, ruleId: string, extra: Partial<ScoredDetection> = {}): ScoredDetection {
  return {
    id: `d${String(seq++).padStart(7, '0')}`,
    ruleId,
    severity,
    occurredAt: at(hours),
    recordedAt: at(hours),
    tactics: ['execution'],
    ...extra,
  };
}

const many = (n: number, f: (i: number) => ScoredDetection) => Array.from({ length: n }, (_, i) => f(i));
const TACTICS = ['initial_access', 'execution', 'persistence', 'discovery', 'impact'];

/** Highest score seen right after any of the detections. */
function peak(detections: ScoredDetection[]): number {
  return Math.max(...detections.map((d) => scoreAt(detections, d.recordedAt, []).score));
}

/** Deterministic shuffle. */
function shuffled<T>(items: T[], seed: number): T[] {
  const out = [...items];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

describe('design scenarios', () => {
  it('20 low signals from 20 rules in 2 hours open', () => {
    expect(peak(many(20, (i) => det(i * 0.1, 'low', `r${i}`)))).toBe(118);
  });

  it('20 low signals from 4 rules do not', () => {
    expect(peak(many(20, (i) => det(i * 0.1, 'low', `r${i % 4}`)))).toBe(53);
  });

  it('300 medium alerts of one rule do not', () => {
    expect(peak(many(300, (i) => det(i * 0.001, 'medium', 'apt')))).toBe(94);
  });

  it('50 medium alerts from 5 rules on a host open', () => {
    expect(peak(many(50, (i) => det(i * 0.01, 'medium', `r${i % 5}`)))).toBe(219);
  });

  // Five rules a day for a week, each rule with its own tactic out of `tactics`,
  // all within one hour or spread over the day.
  const burst = (i: number) => Math.floor(i / 5) * 24 + (i % 5) * 0.1;
  const spread = (i: number) => i * 4.8;
  const daily = (hour: (i: number) => number, tactics: number) =>
    peak(many(35, (i) => det(hour(i), 'medium', `r${i % 5}`, { tactics: [TACTICS[(i % 5) % tactics]] })));

  it('5 medium rules a day for a week, same tactic, do not', () => {
    expect([daily(burst, 1), daily(spread, 1)]).toEqual([75, 58]);
  });

  it('with 3 tactics they open when they come together, not when spread', () => {
    expect([daily(burst, 3), daily(spread, 3)]).toEqual([112, 87]);
  });

  it('spread over the day they need 4 tactics', () => {
    expect([daily(spread, 4), daily(spread, 5)]).toEqual([102, 117]);
  });

  it('one rule gets no tactic bonus however many tactics it names', () => {
    const d = many(300, (i) => det(i * 0.001, 'medium', 'apt', { tactics: ['persistence', 'execution'] }));
    expect(peak(d)).toBe(94);
  });

  it('a noisy rule does not climb with one informational signal', () => {
    const d = many(300, (i) => det(i * 0.001, 'medium', 'apt', { tactics: ['persistence', 'execution'] }));
    for (const tactic of ['execution', 'discovery']) {
      expect(peak([...d, det(0.4, 'informational', 'other', { tactics: [tactic] })])).toBe(95);
    }
  });

  it('20 low signals from 4 rules earn at most 3 extra tactics', () => {
    const d = many(20, (i) => det(i * 0.1, 'low', `r${i % 4}`, { tactics: [TACTICS[i % 5]] }));
    expect(peak(d)).toBe(93);
  });
});

describe('limits of the table', () => {
  it('one medium rule alone opens from 441 alerts in an hour', () => {
    const d = many(441, (i) => det(i * 0.001, 'medium', 'apt'));
    expect(scoreAt(d, at(0.5), []).score).toBe(100);
    expect(scoreAt(d.slice(1), at(0.5), []).score).toBe(99);
  });

  it('a noisy rule and one low signal of another tactic open', () => {
    const d = many(300, (i) => det(i * 0.001, 'medium', 'apt'));
    expect(peak([...d, det(0.4, 'low', 'other', { tactics: ['discovery'] })])).toBe(125);
  });
});

describe('opensNow', () => {
  const late = (hours: number, extra: Partial<ScoredDetection> = {}) =>
    det(0, 'critical', 'a', { recordedAt: at(hours), ...extra });

  it('opens a critical however late it is recorded, within 7 days', () => {
    expect(scoreAt([late(100)], at(100), []).score).toBe(5);
    expect(opensNow([late(100)], at(100), [])).toBe('critical');
    expect(opensNow([late(168)], at(168), [])).toBe('critical');
    expect(opensNow([late(169)], at(169), [])).toBeNull();
  });

  it('says score when the score is enough', () => {
    expect(opensNow([det(0, 'critical', 'a')], at(0), [])).toBe('score');
    expect(opensNow(many(3, (i) => det(0, 'high', `r${i}`)), at(0), [])).toBe('score');
    expect(opensNow([det(0, 'high', 'a')], at(0), [])).toBeNull();
  });

  it('stays quiet after a reset and for a false positive', () => {
    expect(opensNow([late(3)], at(5), [at(4)])).toBeNull();
    expect(opensNow([late(3, { falsePositive: true })], at(3), [])).toBeNull();
  });

  it('follows the group threshold', () => {
    expect(opensNow([late(3)], at(3), [], 50)).toBe('score');
    expect(opensNow([late(100)], at(100), [], 50)).toBe('critical');
    expect(opensNow([late(3)], at(3), [], 200)).toBeNull();
  });
});

describe('formula', () => {
  it('gives the points of each severity to a fresh detection', () => {
    const points = (s: Severity) => scoreAt([det(0, s, 'r')], at(0), []).score;
    expect([points('informational'), points('low'), points('medium'), points('high'), points('critical')])
      .toEqual([1, 6, 15, 40, 100]);
  });

  it('halves every 24 hours in hourly steps and drops after 7 days', () => {
    const d = [det(0, 'critical', 'r')];
    const score = (h: number) => scoreAt(d, at(h), []).score;
    expect([score(0.99), score(1), score(24), score(48), score(168), score(168.01)])
      .toEqual([100, 97, 50, 25, 0, 0]);
    expect(scoreAt(d, at(168), []).contributions).toHaveLength(1);
    expect(scoreAt(d, at(168.01), []).contributions).toHaveLength(0);
  });

  // One rule of 6 points per entry, each with the tactics of its entry.
  const rules = (...tactics: string[][]) =>
    scoreAt(tactics.map((t, i) => det(0, 'low', `r${i}`, { tactics: t })), at(0), []);

  it('adds 25% per further tactic up to double', () => {
    expect(rules(['a'], ['b']).multiplier).toBe(1.25);
    expect(rules(['a'], ['b'], ['c']).multiplier).toBe(1.5);
    expect(rules(...TACTICS.map((t) => [t])).multiplier).toBe(2);
    expect(rules(...'abcdefg'.split('').map((t) => [t])).multiplier).toBe(2);
    expect(rules(['initial-access'], ['Initial_Access']).multiplier).toBe(1);
  });

  it('needs a rule of its own for every further tactic', () => {
    expect(rules(['a', 'b', 'c']).multiplier).toBe(1);
    expect(rules(['a', 'b', 'c'], []).multiplier).toBe(1);
    expect(rules(['a', 'b', 'c'], ['a']).multiplier).toBe(1.25);
    expect(rules(['a'], ['a'], ['a']).multiplier).toBe(1);
    // The first rule has to give up `a` for the second to count.
    expect(rules(['a', 'b'], ['a']).multiplier).toBe(1.25);
    const one = det(0, 'high', 'a', { tactics: ['a'] });
    expect(scoreAt([one, det(0, 'high', 'a', { tactics: ['b'] })], at(0), []).multiplier).toBe(1);
  });

  it('ignores false positives, including their tactics', () => {
    const d = [det(0, 'high', 'a'), det(0, 'high', 'b', { falsePositive: true, tactics: ['impact'] })];
    expect(scoreAt(d, at(0), [])).toMatchObject({ score: 40, multiplier: 1 });
  });

  it('ignores what was recorded up to the latest reset before the moment asked', () => {
    const d = [det(0, 'high', 'a'), det(2, 'high', 'b')];
    expect(scoreAt(d, at(2), [at(1)]).contributions.map((c) => c.ruleId)).toEqual(['b']);
    expect(scoreAt(d, at(2), [at(2), at(1)]).score).toBe(0);
    // A reset in the future of the moment asked does not rewrite history.
    expect(scoreAt(d, at(0), [at(1)]).score).toBe(40);
  });

  it('counts a detection recorded after a reset even if its sender clock is behind', () => {
    const late = det(0, 'high', 'a', { recordedAt: at(3) });
    expect(scoreAt([late], at(3), [at(2)]).score).toBe(36);
  });

  it('does not let a sender clock ahead postpone the decay', () => {
    const ahead = det(72, 'critical', 'a', { recordedAt: at(0) });
    expect(scoreAt([ahead], at(0), []).score).toBe(100);
    expect(scoreAt([ahead], at(24), []).score).toBe(50);
  });

  it('numbers the repeats by time, within the 7 days before each one', () => {
    const repeats = (d: ScoredDetection[], h: number) => scoreAt(d, at(h), []).contributions.map((c) => c.repeat);
    const d = [det(0, 'high', 'a'), det(100, 'high', 'a'), det(200, 'high', 'a')];
    expect(repeats(d, 100)).toEqual([2, 1]);
    // The first one has expired: the others keep their numbers.
    expect(repeats(d, 200)).toEqual([2, 2]);
  });

  it('does not raise the later repeats when one is marked false positive', () => {
    const d = [det(0, 'critical', 'a'), det(144, 'critical', 'a')];
    expect(scoreAt(d, at(144), []).score).toBe(51);
    expect(scoreAt([{ ...d[0], falsePositive: true }, d[1]], at(144), []).score).toBe(50);
  });

  it('can go down when an older repeat arrives late, and never depends on arrival order', () => {
    const recent = det(100, 'high', 'a');
    const older = det(28, 'high', 'a', { recordedAt: at(100) });
    expect(scoreAt([recent], at(100), []).score).toBe(40);
    expect(scoreAt([recent, older], at(100), []).score).toBe(25);
    expect(scoreAt([older, recent], at(100), []).score).toBe(25);
  });

  it('counts a detection once when passed twice', () => {
    const d = det(0, 'high', 'a');
    expect(scoreAt([d, d], at(0), []).score).toBe(40);
  });

  it('gives a late old detection its decayed points', () => {
    const now = [det(100, 'high', 'a')];
    const old = det(28, 'critical', 'b', { recordedAt: at(100) });
    expect(scoreAt(now, at(100), []).score).toBe(40);
    expect(scoreAt([...now, old], at(100), []).score).toBe(52);
    const tooOld = det(-100, 'critical', 'c', { recordedAt: at(100) });
    expect(scoreAt([...now, tooOld], at(100), []).score).toBe(40);
  });
});

function mixed(n: number, seed: number): ScoredDetection[] {
  const severities: Severity[] = ['informational', 'low', 'medium', 'high', 'critical'];
  let s = seed;
  const next = (m: number) => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return Math.floor((s / 2147483648) * m);
  };
  return many(n, () =>
    det(next(300), severities[next(next(4) ? 3 : 5)], `r${next(6)}`, { tactics: [TACTICS[next(5)]] }),
  );
}

describe('properties', () => {
  it('contributions add up exactly to the score, whole points', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const d = mixed(80, seed);
      for (let h = 0; h < 500; h += 7.3) {
        const r = scoreAt(d, at(h), []);
        expect(r.contributions.reduce((sum, c) => sum + c.points, 0)).toBe(r.score);
        expect(r.contributions.every((c) => Number.isInteger(c.points) && c.points >= 0)).toBe(true);
      }
    }
  });

  it('does not depend on the order of the detections', () => {
    const d = mixed(200, 7);
    const expected = scoreAt(d, at(200), [at(50)]);
    for (let seed = 1; seed <= 10; seed++) {
      expect(scoreAt(shuffled(d, seed), at(200), [at(50)])).toEqual(expected);
    }
  });

  it('never rises as time passes without a new detection', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const d = mixed(60, seed);
      let previous = Infinity;
      for (let h = 300; h < 480; h += 0.5) {
        const { score } = scoreAt(d, at(h), [at(150)]);
        expect(score).toBeLessThanOrEqual(previous);
        previous = score;
      }
    }
  });

  it('never rises with a false positive', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const d = mixed(40, seed);
      const whole = scoreAt(d, at(300), []).score;
      for (let i = 0; i < d.length; i++) {
        const without = d.map((x, j) => (j === i ? { ...x, falsePositive: true } : x));
        expect(scoreAt(without, at(300), []).score).toBeLessThanOrEqual(whole);
      }
    }
  });

  it('crosses 100 downward once, and only a new detection brings it back', () => {
    const d = many(3, (i) => det(0, 'high', `r${i}`));
    const series = Array.from({ length: 50 }, (_, h) => (scoreAt(d, at(h), []).score >= OPEN_THRESHOLD ? 1 : 0));
    expect(series.join('')).toMatch(/^1+0+$/);
    expect(scoreAt([...d, det(10, 'high', 'r9')], at(10), []).score).toBeGreaterThanOrEqual(OPEN_THRESHOLD);
  });

  it('handles 100000 detections of one entity', () => {
    const d = mixed(100_000, 3);
    const started = performance.now();
    const r = scoreAt(d, at(300), []);
    expect(performance.now() - started).toBeLessThan(3000);
    expect(r.contributions.reduce((sum, c) => sum + c.points, 0)).toBe(r.score);
  });
});

describe('thresholdFor', () => {
  const groups = [
    { entityType: 'user' as const, threshold: 50, members: ['admin-*', 'ACME\\Root', 'boss@acme.com'] },
    { entityType: 'ip' as const, threshold: 200, members: ['203.0.113.0/24', '2001:db8::/32'] },
    { entityType: 'ip' as const, threshold: 60, members: ['203.0.113.7'] },
    { entityType: 'host' as const, threshold: 70, members: ['db-*.prod'] },
  ];

  it('defaults to 100', () => {
    expect(thresholdFor('host', 'web-1', groups)).toBe(100);
    expect(thresholdFor('ip', '198.51.100.1', groups)).toBe(100);
  });

  it('matches ranges, stars and names', () => {
    expect(thresholdFor('ip', '203.0.113.9', groups)).toBe(200);
    expect(thresholdFor('ip', '2001:db8::1', groups)).toBe(200);
    expect(thresholdFor('ip', '::ffff:203.0.113.9', groups)).toBe(200);
    expect(thresholdFor('host', 'DB-1.PROD', groups)).toBe(70);
    expect(thresholdFor('host', 'db-1.prod.evil', groups)).toBe(100);
    expect(thresholdFor('user', 'acme\\root', groups)).toBe(50);
    expect(thresholdFor('user', 'Boss@ACME.com', groups)).toBe(50);
    expect(thresholdFor('user', 'admin-bob', groups)).toBe(50);
  });

  it('takes the lowest of several groups whatever their order', () => {
    expect(thresholdFor('ip', '203.0.113.7', groups)).toBe(60);
    expect(thresholdFor('ip', '203.0.113.7', [...groups].reverse())).toBe(60);
  });

  it('does not apply a group to another type of entity', () => {
    expect(thresholdFor('host', 'admin-bob', groups)).toBe(100);
  });
});
