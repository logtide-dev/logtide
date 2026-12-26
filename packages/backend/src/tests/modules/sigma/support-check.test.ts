import { describe, it, expect } from 'vitest';
import { checkRuleSupport } from '@logtide/sigma-engine/internals';
import { DETECTION_PACKS } from '../../../modules/detection-packs/pack-definitions.js';

const rule = (detection: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({
    id: 'r',
    title: 't',
    level: 'medium',
    status: 'stable',
    logsource: { product: 'any' },
    detection,
    ...extra,
  }) as any;

const codes = (detection: Record<string, unknown>) =>
  checkRuleSupport(rule(detection)).problems.map((p) => p.code);

const sel = (selection: unknown, condition: unknown = 'sel') => ({ sel: selection, condition });

describe('checkRuleSupport', () => {
  it.each([
    ['aggregation with count()', sel({ a: 'x' }, 'sel | count() > 5'), 'aggregation'],
    ['near', { a: { f: 1 }, b: { f: 2 }, condition: 'near a and b' }, 'aggregation'],
    ['timeframe', { ...sel({ a: 'x' }), timeframe: '5m' }, 'timeframe'],
    ['no condition', { sel: { a: 'x' } }, 'condition_missing'],
    ['empty condition list', sel({ a: 'x' }, []), 'condition_missing'],
    ['unbalanced brackets', sel({ a: 'x' }, '(sel and sel'), 'condition_syntax'],
    ['dangling operator', sel({ a: 'x' }, 'sel and'), 'condition_syntax'],
    ['two identifiers in a row', sel({ a: 'x' }, 'sel sel'), 'condition_syntax'],
    ['any of', sel({ a: 'x' }, 'any of sel*'), 'condition_syntax'],
    ['undefined selection', sel({ a: 'x' }, 'sel and not other'), 'unknown_selection'],
    ['pattern without selections', sel({ a: 'x' }, 'sel and not 1 of filter*'), 'unknown_selection'],
    ['unknown modifier', sel({ 'a|foo': 'x' }), 'unknown_modifier'],
    ['neq', sel({ 'a|neq': 'x' }), 'unsupported_modifier'],
    ['fieldref with a number', sel({ 'a|fieldref': 5 }), 'invalid_value'],
    ['fieldref with a regex', sel({ 'a|fieldref|re': 'b' }), 'modifier_combination'],
    ['expand', sel({ 'a|expand': '%admins%' }), 'unsupported_modifier'],
    ['time modifier', sel({ 'a|hour': 3 }), 'unsupported_modifier'],
    ['two comparators', sel({ 'a|contains|startswith': 'x' }), 'modifier_combination'],
    ['regex flag without re', sel({ 'a|i': 'x' }), 'modifier_combination'],
    ['exists with others', sel({ 'a|exists|contains': true }), 'modifier_combination'],
    ['base64 without position', sel({ 'a|base64': 'x' }), 'modifier_combination'],
    ['utf16 without base64', sel({ 'a|wide|contains': 'x' }), 'modifier_combination'],
    ['encoding after comparator', sel({ 'a|contains|base64offset': 'x' }), 'modifier_combination'],
    ['wildcard under base64', sel({ 'a|base64offset|contains': 'a*b' }), 'invalid_value'],
    ['exists not boolean', sel({ 'a|exists': 'yes' }), 'invalid_value'],
    ['null in a list', sel({ a: ['x', null] }), 'invalid_value'],
    ['empty list', sel({ a: [] }), 'invalid_value'],
    ['object value', sel({ a: { b: 1 } }), 'invalid_value'],
    ['number comparison with text', sel({ 'a|gt': 'ten' }), 'invalid_value'],
    ['null with contains', sel({ 'a|contains': null }), 'invalid_value'],
    ['scalar selection', sel('evil'), 'invalid_selection'],
    ['empty map', sel({}), 'invalid_selection'],
    ['empty keyword list', sel([]), 'invalid_selection'],
    ['broken regex', sel({ 'a|re': '(' }), 'invalid_regex'],
    ['catastrophic regex', sel({ 'a|re': '(a+)+$' }), 'unsafe_regex'],
    ['very long regex', sel({ 'a|re': 'a'.repeat(600) }), 'unsafe_regex'],
    ['PCRE anchor JavaScript reads as a letter', sel({ 'a|re': 'foo\\Z' }), 'unsupported_regex'],
    ['POSIX class', sel({ 'a|re': '[[:digit:]]+' }), 'unsupported_regex'],
    ['bad cidr', sel({ 'a|cidr': '10.0.0.0/40' }), 'invalid_cidr'],
  ])('refuses %s', (_name, detection, code) => {
    const result = checkRuleSupport(rule(detection as Record<string, unknown>));
    expect(result.supported).toBe(false);
    expect(result.problems.map((p) => p.code)).toContain(code);
    for (const p of result.problems) {
      expect(p.message.length).toBeGreaterThan(10);
      expect(p.path.length).toBeGreaterThan(0);
    }
  });

  it('refuses correlation rules and filters', () => {
    expect(checkRuleSupport(rule({ condition: 'x' }, { correlation: {} })).problems[0].code).toBe('correlation');
    expect(checkRuleSupport(rule(sel({ a: 'x' }), { filter: {} })).problems[0].code).toBe('sigma_filter');
  });

  it('ignores a selection the condition never uses', () => {
    expect(codes({ sel: { a: 'x' }, old: { 'b|foo': 'y' }, condition: 'sel' })).toEqual([]);
  });

  it.each([
    ['lists of maps', sel([{ a: 'x' }, { 'b|endswith': 'y' }])],
    ['null', sel({ a: null })],
    ['keywords with all', sel({ '|all': ['x', 'y'] })],
    ['condition list', { a: { f: 1 }, b: { f: 2 }, condition: ['a', 'b'] }],
    ['upper case names', { Sel: { a: 'x' }, condition: 'Sel' }],
    ['all of them', { a: { f: 1 }, condition: 'all of them' }],
    ['n of', { a1: { f: 1 }, a2: { f: 2 }, condition: '2 of a*' }],
    ['ipv6 cidr', sel({ 'a|cidr': ['fe80::/10', '::1'] })],
    ['inline regex flags', sel({ 'a|re': '(?i)abc' })],
    ['windash contains all', sel({ 'a|contains|all|windash': [' -a ', ' -b '] })],
    ['wide base64', sel({ 'a|wide|base64offset|contains': 'x' })],
    ['cased, exists and comparisons', sel({ 'a|cased': 'X', 'b|exists': false, 'c|gte': 4 })],
  ])('accepts %s', (_name, detection) => {
    expect(checkRuleSupport(rule(detection as Record<string, unknown>))).toEqual({ supported: true, problems: [] });
  });

  it('accepts every detection pack rule', () => {
    const refused = DETECTION_PACKS.flatMap((p) =>
      p.rules
        .map((r) => ({ id: `${p.id}/${r.id}`, ...checkRuleSupport(rule(r.detection as any, { logsource: r.logsource })) }))
        .filter((r) => !r.supported)
    );
    expect(refused).toEqual([]);
  });
});
