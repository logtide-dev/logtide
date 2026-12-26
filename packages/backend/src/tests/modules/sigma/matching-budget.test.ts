import { describe, it, expect, vi, beforeEach } from 'vitest';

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
  RULE_BATCH_ALLOWANCE_MS,
  type RuleErrorSummary,
} from '../../../modules/sigma/detection-engine.js';
import {
  MIN_GIVE_UP_WORK,
  RULE_LOG_LIMIT_MS,
  SigmaFieldMatcher,
  SigmaParser,
} from '@logtide/sigma-engine/internals';

const rule = (detection: Record<string, unknown>, id = 'r') =>
  ({ id, title: 't', level: 'medium', status: 'stable', logsource: {}, detection }) as any;
const sel = (selection: unknown, condition = 'sel') => ({ sel: selection, condition });

function run(detection: Record<string, unknown>, metadata: Record<string, unknown>) {
  const errors: string[] = [];
  const started = performance.now();
  const match = SigmaDetectionEngine.matchRule(rule(detection), { message: 'm', metadata }, undefined, (_id, m) =>
    errors.push(m)
  );
  return { matched: match !== null, errors, ms: performance.now() - started };
}

const values = (n: number, make: (i: number) => string) => Array.from({ length: n }, (_, i) => make(i));
const list = (n: number) => values(n, (i) => `element${i}`);

describe('many values against a long list', () => {
  it('compares plain values through a set', () => {
    const many = values(19_000, (i) => `value${i}`);
    const miss = run(sel({ f: many }), { f: list(10_000) });
    expect(miss).toMatchObject({ matched: false, errors: [] });
    expect(miss.ms).toBeLessThan(1000);
    const hit = run(sel({ f: [...many, 'ELEMENT9999'] }), { f: list(10_000) });
    expect(hit).toMatchObject({ matched: true, errors: [] });
    expect(run(sel({ 'f|all': ['element1', 'Element2'] }), { f: list(10_000) }).matched).toBe(true);
    expect(run(sel({ 'f|all': ['element1', 'nothing'] }), { f: list(10_000) }).matched).toBe(false);
  });

  it('reads repeated values once', () => {
    const repeated = run(sel({ 'f|contains': Array(19_000).fill('*a') }), { f: Array(1000).fill(1) });
    expect(repeated).toMatchObject({ matched: false, errors: [] });
    expect(repeated.ms).toBeLessThan(500);
  });

  it('stops at its budget and says so, instead of answering "no match" in silence', () => {
    const contains = run(sel({ 'f|contains': values(19_000, (i) => `zz${i}`) }), { f: list(10_000) });
    expect(contains.matched).toBe(false);
    expect(contains.errors).toEqual([expect.stringContaining('too many comparisons')]);
    expect(contains.ms).toBeLessThan(2000);

    // under "not" the detection is kept: a filter that cannot be checked hides nothing
    const negated = run({ a: { x: '1' }, f: { 'f|contains': values(19_000, (i) => `zz${i}`) }, condition: 'a and not f' }, {
      x: '1',
      f: list(10_000),
    });
    expect(negated.matched).toBe(true);
    expect(negated.errors).toHaveLength(1);
  });

  it('finds a match before the budget is spent', () => {
    const early = run(sel({ 'f|contains': ['element0', ...values(19_000, (i) => `zz${i}`)] }), { f: list(10_000) });
    expect(early).toMatchObject({ matched: true, errors: [] });
  });

  it('counts keywords, regular expressions and long texts too', () => {
    const keywords = run({ k: values(19_000, (i) => `zz${i}`), condition: 'k' }, { f: list(10_000) });
    expect(keywords.errors).toHaveLength(1);
    expect(keywords.ms).toBeLessThan(2000);
    // simple expressions are settled without the worker: a real "no match"
    expect(run(sel({ 'f|re': values(20, (i) => `zz${i}$`) }), { f: list(10_000) })).toMatchObject({ matched: false, errors: [] });
    // these could be slow, so the worker runs them, and their time is counted
    const regexes = run(sel({ 'f|re': values(20, (i) => `l.*.*.*\\d{${9 + i}}$`) }), { f: list(10_000) });
    expect(regexes.errors).toHaveLength(1);
    expect(regexes.ms).toBeLessThan(5000);
    const long = run(sel({ 'f|contains': values(19_000, (i) => `zz${i}`) }), { f: 'a'.repeat(1_000_000) });
    // a fast machine is done before the time is up
    expect(long.errors.length).toBeLessThanOrEqual(1);
    expect(long.ms).toBeLessThan(3000);
  });

  it('leaves room for the largest rules on ordinary logs', () => {
    // the largest SigmaHQ rule on a list of 200 is far below what is ever given up on
    expect(MIN_GIVE_UP_WORK).toBeGreaterThan(4_500 * 200 * 40);
    expect(RULE_LOG_LIMIT_MS).toBe(250);
    const big = run(sel({ 'f|contains': values(4_500, (i) => `zz${i}`) }), { f: list(100) });
    expect(big.errors).toEqual([]);
  });

  it('budgets a selection asked on its own', () => {
    expect(() =>
      SigmaFieldMatcher.matchSelection({ f: list(10_000) }, { 'f|contains': values(19_000, (i) => `zz${i}`) })
    ).toThrow('too many comparisons');
  });
});

describe('a small file that stands for megabytes', () => {
  it('is refused', () => {
    const yaml = `title: t\nx: &a "${'q'.repeat(800)}"\nlogsource: {product: linux}\ndetection:\n  s:\n    f|contains: [${Array(4900).fill('*a').join(',')}]\n  condition: s\n`;
    expect(SigmaParser.parse(yaml).errors[0]).toContain('too large');
  });
});

describe('a batch with one expensive rule', () => {
  beforeEach(() => {
    const stored = (id: string, detection: unknown) => ({
      id,
      title: id,
      logsource: {},
      detection,
      conversion_status: 'success',
      support_version: 1,
      state: 'production',
    });
    rows.rules = [
      stored('slow', sel({ 'f|contains': values(19_000, (i) => `zz${i}`) })),
      stored('cheap', sel({ x: '1' })),
    ];
  });

  it('keeps the other rules and other work going, and reports what it skipped', async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    const logs = Array.from({ length: 60 }, () => ({ message: 'm', metadata: { x: '1', f: list(2_000) } }));
    const errors = new Map<string, RuleErrorSummary>();
    const started = performance.now();
    const results = await SigmaDetectionEngine.evaluateBatch(logs, 'org', undefined, errors);
    const took = performance.now() - started;
    clearInterval(timer);

    expect([...results.values()].every((r) => r.matchedRules.map((m) => m.sigmaRuleId).join() === 'cheap')).toBe(true);
    expect(errors.get('slow')!.count).toBe(60);
    expect(errors.has('cheap')).toBe(false);
    // the event loop was given back between logs
    expect(ticks).toBeGreaterThan(3);
    expect(took).toBeLessThan(RULE_BATCH_ALLOWANCE_MS * 3);
  }, 60_000);
});
