import { describe, it, expect } from 'vitest';
import { requiredBranches, ruleFields } from '../../../modules/sigma/logsource/requirements.js';
import { evaluateRule, type ServiceFacts } from '../../../modules/sigma/logsource/readiness-state.js';
import { createResolver, type MappingRow } from '../../../modules/sigma/logsource/resolver.js';

const sorted = (branches: string[][]) => branches.map((b) => [...b].sort()).sort();

describe('the fields a branch of a rule needs', () => {
  it('joins with "and" and offers each side of "or"', () => {
    const detection = {
      a: { 'x|contains': 'v' },
      b: { y: 1 },
      c: [{ z: 'v' }, { w: 'v' }],
      condition: '(a or b) and c',
    };
    expect(sorted(requiredBranches(detection))).toEqual([['w', 'x'], ['w', 'y'], ['x', 'z'], ['y', 'z']]);
  });

  it('needs nothing for filters, keywords, null and |exists: false', () => {
    const detection = {
      selection: { a: 'v', b: null, 'c|exists': false },
      filter: { d: 'v' },
      keywords: ['boom'],
      condition: ['selection and not filter', 'keywords'],
    };
    // keywords alone need no field, which makes the other branch redundant
    expect(requiredBranches(detection)).toEqual([[]]);
    expect(requiredBranches({ ...detection, condition: 'selection and not filter' })).toEqual([['a']]);
    expect([...ruleFields(detection)].sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('reads "1 of" and "all of"', () => {
    const detection = { s_a: { a: 1 }, s_b: { b: 1 }, condition: '1 of s_*' };
    expect(sorted(requiredBranches(detection))).toEqual([['a'], ['b']]);
    expect(requiredBranches({ ...detection, condition: 'all of them' })).toEqual([['a', 'b']]);
  });

  it('stays small and optimistic for a huge rule', () => {
    const detection: Record<string, unknown> = { condition: Array.from({ length: 12 }, (_, i) => `1 of s${i}_*`).join(' and ') };
    for (let i = 0; i < 12; i++) for (let j = 0; j < 4; j++) detection[`s${i}_${j}`] = { common: 1, [`f${i}_${j}`]: 1 };
    const branches = requiredBranches(detection);
    expect(branches.length).toBeLessThanOrEqual(64);
    expect(branches.some((b) => b.length <= 13)).toBe(true);
  });
});

describe('can it match', () => {
  const rule = {
    supported: true,
    logsource: { category: 'webserver' },
    detection: { selection: { 'cs-user-agent|contains': 'sqlmap', 'cs-method': 'GET' }, condition: 'selection' },
  };
  const facts = (service: string, ...keys: string[]): ServiceFacts => ({ service, keys, products: [], categories: [] });
  const nginx: MappingRow = { servicePattern: 'nginx', product: null, category: 'webserver', service: null, quietUntil: null };
  const mapped = createResolver([nginx], []);
  const unmapped = createResolver([], []);

  it('has no logs without a mapping', () => {
    expect(evaluateRule(rule, [facts('nginx', 'user_agent', 'http_method')], unmapped)).toEqual({ state: 'no_logs', missing: [] });
  });

  it('can match through the aliases of a mapping', () => {
    expect(evaluateRule(rule, [facts('nginx', 'user_agent', 'http_method')], mapped)).toEqual({ state: 'can_match', missing: [] });
  });

  it('says which fields are missing', () => {
    expect(evaluateRule(rule, [facts('nginx', 'user_agent'), facts('api', 'x')], mapped)).toEqual({
      state: 'missing_fields',
      missing: ['cs-method'],
    });
  });

  it('finds the source that has the fields next to one that has not', () => {
    const two = createResolver([nginx, { ...nginx, servicePattern: 'quiet' }], []);
    expect(evaluateRule(rule, [facts('nginx'), facts('quiet', 'cs-user-agent', 'cs-method')], two).state).toBe('can_match');
  });

  it('keeps matching logs that declare the logsource themselves', () => {
    const service: ServiceFacts = { service: 'api', keys: ['category', 'cs-user-agent', 'cs-method'], products: [], categories: ['webserver'] };
    expect(evaluateRule(rule, [service], unmapped).state).toBe('can_match');
  });

  it('reports an unsupported rule first', () => {
    expect(evaluateRule({ ...rule, supported: false }, [], mapped).state).toBe('not_supported');
  });
});
