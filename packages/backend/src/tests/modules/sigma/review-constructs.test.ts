import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../database/connection.js', () => ({ db: {} }));

import { planRuleUpgrade, withoutCount } from '../../../modules/sigma/rule-upgrade.js';
import { SigmaDetectionEngine } from '../../../modules/sigma/detection-engine.js';
import { SigmaConditionEvaluator } from '../../../modules/sigma/condition-evaluator.js';
import { oldCondition } from '../../fixtures/sigma-old/condition.js';

const plan = (detection: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  planRuleUpgrade({
    id: 'r',
    sigma_id: 'mine',
    sigmahq_path: null,
    logsource: { product: 'any' },
    detection: JSON.parse(JSON.stringify(detection)),
    raw_yaml: null,
    conversion_status: 'success',
    support_version: null,
    ...extra,
  });

/** What the engine does with the rule after the upgrade; null when it is off. */
function after(detection: Record<string, unknown>, metadata: Record<string, unknown>): boolean | null {
  const upgraded = plan(detection);
  if (!upgraded.support.supported && !upgraded.ignoresCount) return null;
  const run = upgraded.ignoresCount ? withoutCount(upgraded.detection) : upgraded.detection;
  return (
    SigmaDetectionEngine.matchRule(
      { id: 'r', title: 't', level: 'high', status: 'stable', logsource: {}, detection: run } as any,
      { service: 's', level: 'info', message: 'm', metadata }
    ) !== null
  );
}

const two = (condition: string) => ({ a: { a: '1' }, b: { b: '1' }, condition });

describe('near', () => {
  it.each([
    'a | near b',
    'a | near a and b',
    'a or near a and b',
    'a near b',
  ])('keeps "%s" running as the part before matched, marked', (condition) => {
    const upgraded = plan(two(condition));
    expect(upgraded.ignoresCount).toBe(true);
    expect(upgraded.detection.condition).toBe(condition);
    expect(after(two(condition), { a: '1' })).toBe(true);
    expect(after(two(condition), { b: '1' })).toBe(false);
  });

  it.each(['near a and b', 'a and near b', 'a|near b'])('switches off "%s", which never fired', (condition) => {
    const upgraded = plan(two(condition));
    expect(upgraded.ignoresCount).toBe(false);
    expect(upgraded.support.supported).toBe(false);
  });

  it('switches off a counting rule that 1.9.3 could not run at all', () => {
    const listed = { a: [{ a: '1' }], condition: 'a | count() > 1' };
    expect(plan(listed).ignoresCount).toBe(false);
  });

  it('refuses a new one', () => {
    expect(plan(two('a | near b'), { support_version: 0 }).support.problems[0].code).toBe('aggregation');
  });
});

describe('conditions 1.9.3 read only in part', () => {
  it.each(['a b', 'a and (b or a', 'a )', 'a or any of b*', 'a or', '0 of a* and a', 'not'])(
    'keeps "%s" as it was evaluated',
    (condition) => {
      for (const a of [false, true]) {
        for (const b of [false, true]) {
          const old = oldCondition(condition, { a, b });
          expect([condition, a, b, after(two(condition), { ...(a ? { a: '1' } : {}), ...(b ? { b: '1' } : {}) })]).toEqual(
            [condition, a, b, old]
          );
        }
      }
    }
  );

  it('matches 1.9.3 on random conditions, and switches off only what never fired', () => {
    const words = ['a', 'b', '_c', 'x', 'and', 'or', 'not', '(', ')', '1 of', 'all of', 'them', 'a*', 'z*', 'near', '|', '2 of'];
    let seed = 7;
    const random = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
    const wrong: unknown[] = [];
    let fired = 0;
    for (let round = 0; round < 6000; round++) {
      const condition = Array.from({ length: 1 + random(7) }, () => words[random(words.length)]).join(' ');
      const detection = { a: { a: '1' }, b: { b: '1' }, _c: { c: '1' }, condition };
      const outcomes = Array.from({ length: 8 }, (_, mask) => {
        const truth = { a: !!(mask & 1), b: !!(mask & 2), _c: !!(mask & 4) };
        const metadata = { ...(truth.a ? { a: '1' } : {}), ...(truth.b ? { b: '1' } : {}), ...(truth._c ? { c: '1' } : {}) };
        return { old: oldCondition(condition, truth), now: after(detection, metadata) };
      });
      const couldFire = outcomes.some((o) => o.old);
      if (couldFire) fired++;
      const bad = outcomes.some((o) => (o.now === null ? couldFire : o.now !== o.old));
      if (bad) wrong.push({ condition, outcomes: outcomes.map((o) => `${o.old}/${o.now}`).join(' ') });
    }
    expect(fired).toBeGreaterThan(500);
    expect(wrong.slice(0, 5)).toEqual([]);
  });
});

describe('values 1.9.3 never matched or read in its own way', () => {
  const sel = (selection: unknown, condition = 'sel') => ({ sel: selection, other: { o: '1' }, condition });
  const either = (selection: unknown) => sel(selection, 'sel or other');

  it.each([
    ['a regular expression that was never run', either({ 'a|re': '(a+)+$' })],
    ['one that does not compile', either({ 'a|re': '(' })],
    ['a range that is not one', either({ 'a|cidr': '10.0.0.0/99' })],
    ['a comparison with text', either({ 'a|gt': 'ten' })],
  ])('keeps the rest of a rule with %s', (_name, detection) => {
    expect(after(detection, { o: '1' })).toBe(true);
    expect(after(detection, { a: 'aaaa' })).toBe(false);
  });

  it('keeps an empty |all list matching everything', () => {
    expect(after(sel({ 'a|all': [] }), {})).toBe(true);
  });

  it('drops only the bad value of a list', () => {
    const detection = sel({ 'a|re': ['(', 'ev.l'] });
    expect(after(detection, { a: 'evil' })).toBe(true);
  });

  it('switches off a rule that could never fire', () => {
    expect(after(sel({ 'a|re': '(a+)+$' }), { a: 'aaaa' })).toBeNull();
    expect(after(sel({ 'a|re': '(' }, 'sel and other'), { a: 'x', o: '1' })).toBeNull();
    expect(after(sel({ a: 'x' }, 'sel and missing'), { a: 'x' })).toBeNull();
  });

  it.each([
    ['null under contains, read as the word', { 'a|contains': null }, 'a null value'],
    ['a map as a value', { a: { b: 1 } }, '[object Object]'],
    ['a PCRE anchor JavaScript read as a letter', { 'a|re': 'x\\Z' }, 'xz'],
    ['a POSIX class as JavaScript read it', { 'a|re': '[[:digit:]]+' }, 'd]'],
  ])('keeps %s', (_name, selection, value) => {
    expect(after(sel(selection), { a: value })).toBe(true);
  });

  it('evaluates the written conditions with the same engine', () => {
    expect(SigmaConditionEvaluator.evaluateDetection({ a: { a: '1' }, condition: '1 of a*' }, { a: '1' })).toBe(true);
  });
});
