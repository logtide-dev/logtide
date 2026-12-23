/**
 * One search of a long text can take seconds by itself: the deadline is looked
 * at from inside, and searches with "?" or dashes read each character once.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

const rows = vi.hoisted(() => ({ rules: [] as any[] }));
vi.mock('../../../database/connection.js', () => {
  const chain = (table: string): any => {
    const query: any = {
      selectAll: () => query,
      select: () => query,
      where: () => query,
      execute: async () => (table === 'sigma_rules' ? rows.rules : []),
    };
    return query;
  };
  return { db: { selectFrom: chain } };
});
vi.mock('../../../modules/sigma/logsource/mapping-service.js', () => ({ loadLogsourceResolver: async () => null }));

import {
  SigmaDetectionEngine,
  organizationLimit,
  COSTLY_MARK_MS,
  type RuleErrorSummary,
} from '../../../modules/sigma/detection-engine.js';
import { textMatcher } from '../../../modules/sigma/value-pattern.js';

function run(detection: Record<string, unknown>, metadata: Record<string, unknown>, message = 'm') {
  const errors: string[] = [];
  const started = performance.now();
  const match = SigmaDetectionEngine.matchRule(
    { id: 'r', title: 't', level: 'high', status: 'stable', logsource: {}, detection } as any,
    { message, metadata },
    undefined,
    (_id, m) => errors.push(m)
  );
  return { matched: match !== null, errors, ms: performance.now() - started };
}

const ten = (make: (i: number) => string) => Array.from({ length: 10 }, (_, i) => make(i));
const marks = (n: number) => `aa${'?a'.repeat(n)}?b`;
const dashes = (n: number) => `${'a-'.repeat(n)}b`;

describe('searches that used to take seconds', () => {
  it('wildcard keywords on a long message', () => {
    const result = run({ kw: ten((i) => marks(450 - i)), condition: 'kw' }, {}, 'a'.repeat(300_000));
    expect(result.matched).toBe(false);
    expect(result.ms).toBeLessThan(3000);
  });

  it('|windash values on long list elements', () => {
    const result = run(
      { s: { 'c|windash|contains': ten((i) => dashes(450 - i)) }, condition: 's' },
      { c: Array(4).fill('a-'.repeat(50_000)) }
    );
    expect(result.matched).toBe(false);
    expect(result.ms).toBeLessThan(3000);
  });

  it('gives up inside one search, and says so', () => {
    // 2000 different values whose literal parts are found everywhere in the text
    const many = Array.from(
      { length: 2000 },
      (_, i) => `${[...i.toString(2).padStart(11, '0')].map((bit) => (bit === '1' ? '?a' : 'a?')).join('')}${'?a'.repeat(400)}?b`
    );
    const result = run({ kw: many, condition: 'kw' }, {}, 'a'.repeat(400_000));
    expect(result.errors).toEqual([expect.stringContaining('too many comparisons')]);
    expect(result.ms).toBeLessThan(3000);
  });

  it.each([
    ['cidr', { 'f|cidr': Array.from({ length: 19_000 }, (_, i) => `10.${i >> 8}.${i & 255}.0/24`) }, Array(5000).fill('192.0.2.1')],
    ['base64offset', { 'f|base64offset|contains': Array.from({ length: 19_000 }, (_, i) => `zz${i}`) }, 'A'.repeat(500_000)],
    ['utf16', { 'f|wide|base64|contains': Array.from({ length: 19_000 }, (_, i) => `zz${i}`) }, 'A'.repeat(500_000)],
    ['numbers', { 'f|gt': Array.from({ length: 19_000 }, (_, i) => 1e9 + i) }, Array(10_000).fill('5')],
  ])('%s values against much text', (_name, selection, value) => {
    const result = run({ s: selection, condition: 's' }, { f: value });
    expect(result.ms).toBeLessThan(3000);
  });

  it('|exists through a huge list of objects, asked by many maps', () => {
    const maps = Array.from({ length: 5000 }, (_, i) => ({ [`a.missing${i}|exists`]: true }));
    const result = run({ s: maps, condition: 's' }, { a: Array(20_000).fill({ b: 1 }) });
    expect(result.matched).toBe(false);
    // a CI runner that also measures coverage took 11 s
    expect(result.ms).toBeLessThan(25_000);
  });
});

/** A reference that cannot backtrack: which lengths of the value fit up to each character. */
function found(value: string, text: string, windash: boolean): boolean {
  const dashes = '-/\u2013\u2014\u2015';
  let states = new Array<boolean>(value.length + 1).fill(false);
  const open = () => {
    states[0] = true;
    for (let i = 0; i < value.length; i++) if (states[i] && value[i] === '*') states[i + 1] = true;
  };
  open();
  if (states[value.length]) return true;
  for (const c of text) {
    const next = new Array<boolean>(value.length + 1).fill(false);
    for (let i = 0; i < value.length; i++) {
      if (!states[i]) continue;
      const v = value[i];
      if (v === '*') next[i] = next[i + 1] = true;
      else if (v === '?' || v === c || (windash && dashes.includes(v) && dashes.includes(c))) next[i + 1] = true;
    }
    states = next;
    open();
    if (states[value.length]) return true;
  }
  return false;
}

describe('searching bit by bit answers as searching place by place', () => {
  it('on random values with "?", "*" and dashes', () => {
    let seed = 11;
    const random = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
    const alphabet = ['a', 'a', 'a', 'b', '-', '/', '?', '*'];
    const word = (n: number, letters: number) => Array.from({ length: n }, () => alphabet[random(letters)]).join('');
    const wrong: unknown[] = [];
    for (let round = 0; round < 3000; round++) {
      const value = word(1 + random(round % 10 === 0 ? 80 : 8), alphabet.length);
      const text = word(random(400), 6);
      const windash = random(2) === 1;
      const expected = found(value, text, windash);
      if (textMatcher(value, 'contains', false, windash)(text) !== expected) wrong.push({ value, windash, text });
    }
    expect(wrong.slice(0, 3)).toEqual([]);
  });
});

describe('the share of an organization', () => {
  const stored = (id: string, detection: unknown) => ({
    id,
    title: id,
    logsource: {},
    detection,
    conversion_status: 'success',
    support_version: 1,
    state: 'production',
  });
  const limit = { ...organizationLimit };
  afterEach(() => Object.assign(organizationLimit, limit));

  const many = Array.from({ length: 19_000 }, (_, i) => `zz${i}`);
  const attack = { message: 'm', metadata: { ua: 'zz7 attack' } };
  const flood = { message: 'm', metadata: { ua: 'x'.repeat(4_000_000) } };

  it('is not used up for ordinary logs by a flood of long ones', async () => {
    organizationLimit.costlyMs = 500;
    rows.rules = [stored('costly', { s: { 'ua|contains': many }, condition: 's' })];
    const errors = new Map<string, RuleErrorSummary>();
    await SigmaDetectionEngine.evaluateBatch(Array(8).fill(flood), 'flooded', undefined, errors);
    expect(errors.get('costly')!.count).toBe(8);

    const after = await SigmaDetectionEngine.evaluateBatch([attack], 'flooded');
    expect(after.get(0)!.matched).toBe(true);
    // and in the same batch as the flood
    const mixed = await SigmaDetectionEngine.evaluateBatch([...Array(30).fill(flood), attack], 'flooded');
    expect(mixed.get(30)!.matched).toBe(true);
  }, 60_000);

  it('forgets that a rule was costly after a while', async () => {
    organizationLimit.costlyMs = 0;
    rows.rules = [stored('once', { s: { 'ua|contains': many }, condition: 's' })];
    await SigmaDetectionEngine.evaluateBatch([flood], 'fading');
    const held = new Map<string, RuleErrorSummary>();
    await SigmaDetectionEngine.evaluateBatch([flood], 'fading', undefined, held);
    expect(held.get('once')!.message).toContain('used their share');

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + COSTLY_MARK_MS + 1000);
    const tried = new Map<string, RuleErrorSummary>();
    await SigmaDetectionEngine.evaluateBatch([flood], 'fading', undefined, tried);
    vi.useRealTimers();
    expect(tried.get('once')!.message).toContain('too many comparisons');
  }, 60_000);
});

describe('all the time of the rules of an organization counts', () => {
  const stored = (id: string, detection: unknown) => ({
    id,
    title: id,
    logsource: {},
    detection,
    conversion_status: 'success',
    support_version: 1,
    state: 'production',
  });
  const limit = { ...organizationLimit };
  afterEach(() => Object.assign(organizationLimit, limit));

  // Each takes a few milliseconds on the list below: none would be "slow" alone.
  const values = Array.from({ length: 400 }, (_, i) => `zz${i}`);
  const heavy = Array.from({ length: 10 }, (_, i) =>
    stored(`heavy${i}`, { s: { 'f|contains': values.map((v) => `${v}-${i}`) }, condition: 's' })
  );
  const logs = Array.from({ length: 100 }, () => ({ message: 'm', metadata: { f: Array(300).fill('abcdefgh') } }));

  it('holds back rules that are only moderately expensive, and keeps the cheap ones', async () => {
    organizationLimit.costlyMs = 200;
    rows.rules = [...heavy, stored('cheap', { s: { message: 'm' }, condition: 's' })];
    const errors = new Map<string, RuleErrorSummary>();
    const started = performance.now();
    let found = 0;
    for (let batch = 0; batch < 3; batch++) {
      const results = await SigmaDetectionEngine.evaluateBatch(logs, 'moderate', undefined, errors);
      found += [...results.values()].filter((r) => r.matchedRules.some((m) => m.sigmaRuleId === 'cheap')).length;
    }
    expect(found).toBe(300);
    expect(errors.get('heavy0')!.message).toContain('used their share');
    expect(errors.has('cheap')).toBe(false);
    expect(performance.now() - started).toBeLessThan(3000);
  }, 60_000);

  it('does not take one stall of the server for the cost of a rule', async () => {
    organizationLimit.costlyMs = 0;
    rows.rules = Array.from({ length: 20 }, (_, i) => stored(`s${i}`, { s: { message: `x${i}` }, condition: 's' }));
    const real = SigmaDetectionEngine.matchRule.bind(SigmaDetectionEngine);
    const calls = new Map<string, number>();
    const spy = vi.spyOn(SigmaDetectionEngine, 'matchRule').mockImplementation((rule, ...rest) => {
      const call = (calls.get(rule.id) ?? 0) + 1;
      calls.set(rule.id, call);
      // once per rule, early, when little is known about it
      if (call === 3) for (const until = performance.now() + 8; performance.now() < until; );
      return real(rule, ...rest);
    });
    const errors = new Map<string, RuleErrorSummary>();
    await SigmaDetectionEngine.evaluateBatch(logs, 'stalled', undefined, errors);
    spy.mockRestore();
    expect([...errors.keys()]).toEqual([]);
  }, 60_000);

  it.each([
    ['every batch', 1],
    ['every other batch', 2],
  ])('counts one expensive run that comes back %s', async (_when, every) => {
    organizationLimit.costlyMs = 0;
    rows.rules = [stored('spiky', { s: { message: 'x' }, condition: 's' })];
    let batch = 0;
    let call = 0;
    const real = SigmaDetectionEngine.matchRule.bind(SigmaDetectionEngine);
    const spy = vi.spyOn(SigmaDetectionEngine, 'matchRule').mockImplementation((...args) => {
      // late in the batch, when the rule already has many quick runs
      if (++call === 50 && batch % every === 0) for (const until = performance.now() + 60; performance.now() < until; );
      return real(...args);
    });
    const errors = new Map<string, RuleErrorSummary>();
    for (; batch < 7; batch++) {
      call = 0;
      await SigmaDetectionEngine.evaluateBatch(logs, `spiky ${every}`, undefined, errors);
    }
    spy.mockRestore();
    expect(errors.get('spiky')!.message).toContain('used their share');
  }, 60_000);

  it('does not forget an expensive rule because it was held back', async () => {
    organizationLimit.costlyMs = 0;
    rows.rules = [stored('spiky', { s: { message: 'x' }, condition: 's' })];
    const batchLogs = Array.from({ length: 100 }, (_, i) => ({ message: i === 50 ? 'slow' : 'm' }));
    let spikes = 0;
    const real = SigmaDetectionEngine.matchRule.bind(SigmaDetectionEngine);
    const spy = vi.spyOn(SigmaDetectionEngine, 'matchRule').mockImplementation((...args) => {
      if (args[1].message === 'slow') {
        spikes++;
        for (const until = performance.now() + 120; performance.now() < until; );
      }
      return real(...args);
    });
    for (let batch = 0; batch < 12; batch++) await SigmaDetectionEngine.evaluateBatch(batchLogs, 'returning');
    spy.mockRestore();
    expect(spikes).toBeLessThanOrEqual(2);
  }, 60_000);

  it('never holds back ordinary rules, however much time they take together', async () => {
    organizationLimit.costlyMs = 0;
    rows.rules = Array.from({ length: 500 }, (_, i) => stored(`r${i}`, { s: { 'message|contains': `x${i}x` }, condition: 's' }));
    const errors = new Map<string, RuleErrorSummary>();
    for (let batch = 0; batch < 3; batch++) {
      await SigmaDetectionEngine.evaluateBatch(logs, 'ordinary', undefined, errors);
    }
    expect([...errors.keys()]).toEqual([]);
  }, 60_000);
});

describe('one job of an organization has a ceiling, however many rules it has', () => {
  const stored = (id: string, message: string, level = 'medium') => ({
    id,
    title: id,
    level,
    logsource: {},
    detection: { s: { message }, condition: 's' },
    conversion_status: 'success',
    support_version: 1,
    state: 'production',
  });
  const limit = { ...organizationLimit };
  let spy: ReturnType<typeof vi.spyOn> | undefined;
  afterEach(() => {
    Object.assign(organizationLimit, limit);
    spy?.mockRestore();
  });

  /** Rules whose id starts with "slow" take 20 ms on every log. */
  function slowRules(ran: Set<string>) {
    const real = SigmaDetectionEngine.matchRule.bind(SigmaDetectionEngine);
    spy = vi.spyOn(SigmaDetectionEngine, 'matchRule').mockImplementation((rule, ...rest) => {
      if (rule.id.startsWith('slow')) {
        ran.add(rule.id);
        for (const until = performance.now() + 20; performance.now() < until; );
      }
      return real(rule, ...rest);
    });
  }

  const slow = Array.from({ length: 100 }, (_, i) => stored(`slow${i}`, 'x'.repeat(40)));
  const logs = Array.from({ length: 50 }, () => ({ message: 'm' }));

  it('stops the unjudged rules past it, runs the critical and the cheap ones, and judges each in turn', async () => {
    organizationLimit.costlyMs = 200;
    organizationLimit.jobMs = 300;
    // a new window for every look, so that the test need not wait minutes for its samples
    organizationLimit.windowMs = 0;
    rows.rules = [...slow, stored('slow-critical', 'x', 'critical'), stored('cheap', 'm')];
    const ran = new Set<string>();
    slowRules(ran);
    const found: number[] = [];
    const took: number[] = [];
    const errors = new Map<string, RuleErrorSummary>();
    for (let batch = 0; batch < 24; batch++) {
      const started = performance.now();
      const results = await SigmaDetectionEngine.evaluateBatch(logs, 'many', undefined, errors);
      took.push(performance.now() - started);
      found.push([...results.values()].filter((r) => r.matchedRules.length > 0).length);
      if (batch === 0) expect(ran.has('slow-critical')).toBe(true);
    }
    // the cheap rule is the last of the list and runs from the first batch
    expect(found[0]).toBe(50);
    // 101 rules of 20 ms on 50 logs would be 100 s a batch
    expect(Math.max(...took)).toBeLessThan(2000);
    expect(ran.size).toBe(101);
    expect(found.slice(-5)).toEqual([50, 50, 50, 50, 50]);
    expect(errors.get('slow0')!.message).toContain('used their share');
  }, 60_000);

  it('gives unjudged rules a short try, so a cheap one among as large expensive ones runs at once', async () => {
    organizationLimit.costlyMs = 200;
    organizationLimit.jobMs = 2000;
    // as long as the others, and listed last
    rows.rules = [...slow, stored('cheap', `${'m'.padEnd(39, 'm')}`)];
    const real = SigmaDetectionEngine.matchRule.bind(SigmaDetectionEngine);
    spy = vi.spyOn(SigmaDetectionEngine, 'matchRule').mockImplementation((rule, log, flat, onError, mapped, budget) => {
      if (rule.id !== 'cheap') {
        // as the matcher does: given up on at the limit of the budget
        const wait = Math.min(60, budget?.limitMs ?? 60);
        for (const until = performance.now() + wait; performance.now() < until; );
        if (wait < 60) budget!.exhausted = true;
      }
      return real(rule, log, flat, onError, mapped, budget);
    });
    const found = await SigmaDetectionEngine.evaluateBatch(
      logs.map(() => ({ message: 'm'.padEnd(39, 'm') })),
      'trial'
    );
    expect([...found.values()].filter((r) => r.matchedRules.length > 0).length).toBe(50);
  }, 60_000);

  it('does not give up on a cheap rule past the ceiling because the server stalled once', async () => {
    organizationLimit.costlyMs = 200;
    organizationLimit.jobMs = 300;
    rows.rules = [...slow, stored('cheap', 'm')];
    let call = 0;
    const real = SigmaDetectionEngine.matchRule.bind(SigmaDetectionEngine);
    spy = vi.spyOn(SigmaDetectionEngine, 'matchRule').mockImplementation((rule, ...rest) => {
      const wait = rule.id !== 'cheap' ? 20 : ++call % 50 === 6 ? 8 : 0;
      for (const until = performance.now() + wait; performance.now() < until; );
      return real(rule, ...rest);
    });
    const found: number[] = [];
    for (let batch = 0; batch < 4; batch++) {
      const results = await SigmaDetectionEngine.evaluateBatch(logs, 'stall-past');
      found.push([...results.values()].filter((r) => r.matchedRules.some((m) => m.sigmaRuleId === 'cheap')).length);
    }
    expect(found).toEqual([50, 50, 50, 50]);
  }, 60_000);

  it('leaves only the log on which rules that were cheap turn slow', async () => {
    organizationLimit.costlyMs = 200;
    organizationLimit.jobMs = 300;
    rows.rules = [...slow, stored('cheap', 'm')];
    let turned = false;
    const real = SigmaDetectionEngine.matchRule.bind(SigmaDetectionEngine);
    spy = vi.spyOn(SigmaDetectionEngine, 'matchRule').mockImplementation((rule, log, ...rest) => {
      if (turned && rule.id !== 'cheap' && log.message === 'm odd') {
        for (const until = performance.now() + 60; performance.now() < until; );
      }
      return real(rule, log, ...rest);
    });
    const odd = logs.map((log, i) => (i === 10 ? { message: 'm odd' } : log));
    await SigmaDetectionEngine.evaluateBatch(odd, 'one-log');
    turned = true;
    const results = await SigmaDetectionEngine.evaluateBatch(odd, 'one-log');
    expect([...results.values()].filter((r) => r.matchedRules.length > 0).length).toBeGreaterThanOrEqual(49);
  }, 60_000);

  it('holds rules that were cheap and turn slow together on every log', async () => {
    organizationLimit.costlyMs = 200;
    organizationLimit.jobMs = 300;
    rows.rules = slow;
    let turned = false;
    const real = SigmaDetectionEngine.matchRule.bind(SigmaDetectionEngine);
    spy = vi.spyOn(SigmaDetectionEngine, 'matchRule').mockImplementation((rule, ...rest) => {
      if (turned) for (const until = performance.now() + 60; performance.now() < until; );
      return real(rule, ...rest);
    });
    await SigmaDetectionEngine.evaluateBatch(logs, 'turning');
    turned = true;
    const started = performance.now();
    await SigmaDetectionEngine.evaluateBatch(logs, 'turning');
    expect(performance.now() - started).toBeLessThan(2000);
  }, 60_000);

  /** One flood log takes the medium rules 20 ms each; the critical one takes 3 ms on any log. */
  function floodAndHeavy(ran: { heavy: number }) {
    const real = SigmaDetectionEngine.matchRule.bind(SigmaDetectionEngine);
    spy = vi.spyOn(SigmaDetectionEngine, 'matchRule').mockImplementation((rule, log, ...rest) => {
      if (rule.id === 'heavy') ran.heavy++;
      const wait = rule.id === 'heavy' ? 3 : log.message === 'flood' ? 20 : 0;
      for (const until = performance.now() + wait; performance.now() < until; );
      return real(rule, log, ...rest);
    });
    rows.rules = [...slow, stored('heavy', 'm', 'critical')];
  }
  const floodLogs = Array(50).fill({ message: 'flood' });

  it('gives a heavier critical rule back in full some minutes after a flood, whatever traffic goes on', async () => {
    organizationLimit.jobMs = 300;
    const ran = { heavy: 0 };
    floodAndHeavy(ran);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = Date.now();
      await SigmaDetectionEngine.evaluateBatch(floodLogs, 'recovering');
      const found: number[] = [];
      const errors: Array<Map<string, RuleErrorSummary>> = [];
      for (let at = 30_000; at <= COSTLY_MARK_MS + 60_000; at += 30_000) {
        vi.setSystemTime(start + at);
        const told = new Map<string, RuleErrorSummary>();
        const results = await SigmaDetectionEngine.evaluateBatch(logs.slice(0, 20), 'recovering', undefined, told);
        found.push([...results.values()].filter((r) => r.matched).length);
        errors.push(told);
      }
      expect(Math.max(...found.slice(0, 9))).toBeLessThan(20);
      expect(found.slice(-2)).toEqual([20, 20]);
      expect(errors.at(-1)!.size).toBe(0);
      // since the flood, when it was first held back
      const since = errors[4].get('heavy')!.heldSince!.getTime();
      expect(since - start).toBeLessThan(1000);
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);

  it('tries a held back rule again once in a while, also when batches are small', async () => {
    organizationLimit.jobMs = 300;
    const ran = { heavy: 0 };
    floodAndHeavy(ran);
    await SigmaDetectionEngine.evaluateBatch(floodLogs, 'small');
    ran.heavy = 0;
    for (let batch = 0; batch < 41; batch++) await SigmaDetectionEngine.evaluateBatch(logs.slice(0, 5), 'small');
    expect(ran.heavy).toBeGreaterThanOrEqual(1);
    expect(ran.heavy).toBeLessThanOrEqual(3);
  }, 60_000);

  it('stops after its time when asked to, and the ceiling counts over all the parts', async () => {
    organizationLimit.jobMs = 300;
    organizationLimit.totalMs = 100;
    const ran = { heavy: 0 };
    floodAndHeavy(ran);
    rows.rules = slow.slice(0, 5);
    // 100 ms a log, 50 of them over what is free: no part alone reaches the ceiling
    const judged: number[] = [];
    let spent: number | undefined;
    for (let from = 0; from < floodLogs.length; ) {
      const part: { spent?: number; next?: number } = { spent };
      const results = await SigmaDetectionEngine.evaluateBatch(floodLogs.slice(from), 'parts', undefined, undefined, part);
      expect(results.size).toBe(part.next ?? floodLogs.length - from);
      judged.push(results.size);
      spent = part.spent;
      from += results.size;
    }
    expect(judged.reduce((a, b) => a + b, 0)).toBe(50);
    expect(judged.length).toBeGreaterThan(2);
    expect(spent!).toBeGreaterThan(300);
    // past the ceiling the slow rules are held back, so the last part takes many logs
    expect(judged.at(-1)!).toBeGreaterThan(10);
    // without a part all logs are judged at once
    expect((await SigmaDetectionEngine.evaluateBatch(floodLogs, 'whole')).size).toBe(50);
  }, 60_000);
});
