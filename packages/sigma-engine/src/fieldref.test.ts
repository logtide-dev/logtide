import { describe, expect, it } from 'vitest';
import { SigmaConditionEvaluator } from './condition-evaluator.js';
import { loadRules } from './rule-set.js';
import { SqlConversionError, toSql } from './to-sql.js';

const load = (selection: string, options = {}, condition = 'sel') =>
  loadRules(`title: t\nid: r\nlogsource: { product: test }\ndetection:\n  sel:\n    ${selection}\n  condition: ${condition}\n`, options);
const matches = (selection: string, event: Record<string, unknown>, condition = 'sel') => {
  const set = load(selection, {}, condition);
  expect(set.problems).toEqual([]);
  const found = set.match(event).length === 1;
  expect(SigmaConditionEvaluator.evaluateDetection(set.rules[0].detection, { ...event })).toBe(found);
  return found;
};

describe('|fieldref', () => {
  it('compares two fields of the same event', () => {
    expect(matches('Target|fieldref: Image', { Target: 'C:\\A.exe', Image: 'c:\\a.EXE' })).toBe(true);
    expect(matches('Target|fieldref: Image', { Target: 'C:\\b.exe', Image: 'c:\\a.exe' })).toBe(false);
    expect(matches('Port|fieldref: Other', { Port: 443, Other: '443' })).toBe(true);
  });

  it('does not take wildcards in the other field for wildcards', () => {
    expect(matches('Target|fieldref: Image', { Target: 'abc', Image: '*' })).toBe(false);
  });

  it('needs both fields', () => {
    for (const event of [{ Target: 'a' }, { Image: 'a' }, {}, { Target: null, Image: null }]) {
      expect(matches('Target|fieldref: Image', event)).toBe(false);
      expect(matches('Target|fieldref: Image', event, 'not sel')).toBe(true);
    }
  });

  it('takes a position, the case and lists', () => {
    expect(matches('Target|fieldref|endswith: Image', { Target: 'C:\\a.exe', Image: 'A.EXE' })).toBe(true);
    expect(matches('Target|fieldref|startswith: Image', { Target: 'C:\\a.exe', Image: 'A.EXE' })).toBe(false);
    expect(matches('Target|fieldref|contains: Image', { Target: 'xx a.exe yy', Image: 'a.exe' })).toBe(true);
    expect(matches('Target|fieldref|cased: Image', { Target: 'a', Image: 'A' })).toBe(false);
    expect(matches('Target|fieldref: [A, B]', { Target: 'x', A: 'y', B: 'x' })).toBe(true);
    expect(matches('Target|fieldref|all: [A, B]', { Target: 'x', A: 'y', B: 'x' })).toBe(false);
    expect(matches('Target|fieldref: Users', { Target: 'bob', Users: ['ann', 'Bob'] })).toBe(true);
  });

  it('follows the names given for the fields, and tells what it compared', () => {
    const set = load('Target|fieldref: Image', { fields: { Target: 'file.path', Image: 'process.path' } });
    const event = { file: { path: 'x' }, process: { path: 'X' } };
    expect(set.match(event)[0].matchedFields).toEqual({ 'file.path': 'x', 'process.path': 'X' });
  });

  it.each(['a|fieldref|re: b', 'a|fieldref|base64|contains: b', 'a|fieldref: 5', "a|fieldref: ''", "'|fieldref': b"])('refuses %s', (selection) => {
    expect(load(selection).rules).toEqual([]);
  });

  it('is not converted to SQL', () => {
    const [rule] = load('Target|fieldref: Image').rules;
    expect(() => toSql(rule, { dialect: 'postgres', table: 't', columns: { Target: 'a', Image: 'b' } })).toThrow(SqlConversionError);
  });
});
