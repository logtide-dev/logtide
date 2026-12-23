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

import { SigmaDetectionEngine } from '../../../modules/sigma/detection-engine.js';
import { SigmaParser } from '../../../modules/sigma/parser.js';
import {
  boundedRegexTest,
  checkRuleSupport,
  isRegexPoisoned,
  POISON_TTL_MS,
  resetRegexGuard,
  valueWarnings,
} from '@logtide/sigma';
import { matchesLogsource } from '../../../modules/sigma/logsource/resolver.js';

const rule = (detection: Record<string, unknown>, logsource: Record<string, unknown> = {}) =>
  ({ id: 'r', title: 't', level: 'medium', status: 'stable', logsource, detection }) as any;
const match = (detection: Record<string, unknown>, metadata: Record<string, unknown> = {}, message = 'm') =>
  SigmaDetectionEngine.matchRule(rule(detection), { service: 's', level: 'info', message, metadata }) !== null;
const sel = (selection: unknown, condition = 'sel') => ({ sel: selection, condition });
const took = (body: () => unknown) => {
  const started = performance.now();
  body();
  return performance.now() - started;
};

describe('a small rule cannot freeze the process', () => {
  it('matches selection names with wildcards in linear time', () => {
    const name = 'a'.repeat(120);
    const detection = { [name]: { x: '1' }, condition: `1 of ${'a*'.repeat(8)}b` };
    expect(took(() => checkRuleSupport(rule(detection)))).toBeLessThan(1000);
    expect(took(() => match(detection, { x: '1' }))).toBeLessThan(1000);
    expect(match({ [name]: { x: '1' }, condition: '1 of a*a*' }, { x: '1' })).toBe(true);
  });

  it('matches a logsource with many wildcards in linear time', () => {
    const logsource = { service: `${'a*'.repeat(8)}b` };
    expect(took(() => matchesLogsource(logsource, { service: 'a'.repeat(200) }))).toBeLessThan(500);
  });

  it('evaluates each selection once per log', () => {
    const detection: Record<string, unknown> = {};
    for (let i = 0; i < 400; i++) detection[`a${i}`] = { x: `zz${i}` };
    detection.condition = Array(300).fill('1 of a*').join(' or ');
    expect(took(() => match(detection, { x: 'q' }))).toBeLessThan(1500);
  });

  const aliased = (repeats: number, key: string) => {
    const list = `&v [${Array(repeats).fill('a.b').join(',')}]`;
    const map = `&m {${Array.from({ length: repeats }, (_, i) => `k${i}${key}: ${i ? '*v' : list}`).join(',')}}`;
    const maps = Array.from({ length: repeats }, (_, i) => (i ? '*m' : map)).join(',');
    return `title: t\nlogsource: {product: any}\ndetection:\n  s: [${maps}]\n  condition: s\n`;
  };

  it('refuses YAML aliases that expand without end', () => {
    const parsed = SigmaParser.parse(aliased(60, '|re'));
    expect(parsed.rule).toBeNull();
    expect(parsed.errors[0]).toContain('aliases');
    const loop = SigmaParser.parse('title: t\nlogsource: {product: any}\ndetection:\n  s: &a [*a]\n  condition: s\n');
    expect(loop.rule).toBeNull();
  });

  it('checks a rule with many repeated values quickly, and refuses too many', () => {
    const many = sel({ 'a|re': Array(5000).fill('a.b') });
    expect(took(() => checkRuleSupport(rule(many)))).toBeLessThan(1000);
    const tooMany = checkRuleSupport(rule(sel({ a: Array(25_000).fill('x') })));
    expect(tooMany.problems.map((p) => p.code)).toEqual(['too_large']);
    const manyRegexes = checkRuleSupport(rule(sel({ 'a|re': Array.from({ length: 600 }, (_, i) => `a${i}`) })));
    expect(manyRegexes.problems.map((p) => p.code)).toEqual(['too_large']);
  });

  it('keeps a wildcard value and a long log cheap', () => {
    const text = 'a'.repeat(100_000);
    expect(took(() => match(sel({ 'message|contains': `${'a'.repeat(1000)}?b` }), {}, text))).toBeLessThan(1500);
    expect(took(() => match(sel({ 'message|contains': `a*${'a'.repeat(500)}b` }), {}, text))).toBeLessThan(1500);
    const long = checkRuleSupport(rule(sel({ 'message|contains': `${'a'.repeat(20_000)}?b` })));
    expect(long.problems.map((p) => p.code)).toEqual(['value_too_long']);
    expect(took(() => match(sel({ 'message|contains': `${'a'.repeat(20_000)}?b` }), {}, text))).toBeLessThan(500);
    // no limit without wildcards
    expect(checkRuleSupport(rule(sel({ a: 'x'.repeat(5000) }))).supported).toBe(true);
  });

  it('still finds wildcard values', () => {
    expect(match(sel({ a: 'ab*cd?f*' }), { a: 'abXXcdefZ' })).toBe(true);
    expect(match(sel({ a: 'ab*cd?f' }), { a: 'abcdefg' })).toBe(false);
    expect(match(sel({ 'a|contains': '??x' }), { a: 'abxd' })).toBe(true);
    expect(match(sel({ 'a|endswith': 'b*b' }), { a: 'ab' })).toBe(false);
    expect(match(sel({ 'a|contains|windash': ' -f ?x' }), { a: 'cmd /f 1x' })).toBe(true);
  });

  it('warns when a value ends in an escaped asterisk', () => {
    expect(valueWarnings(sel({ Image: 'C:\\Users\\*' }))).toHaveLength(1);
    expect(valueWarnings(sel({ Image: 'C:\\Users\\\\*' }))).toEqual([]);
    expect(valueWarnings(sel({ Image: '*' }))).toEqual([]);
  });
});

describe('a regular expression that times out', () => {
  beforeEach(() => resetRegexGuard());
  const evil = `${'a'.repeat(40)}!`;
  const pattern = '(a|aa)+$';

  it('is skipped for that organization only, for long values, for a while', () => {
    expect(boundedRegexTest(pattern, '', evil, 100, 'org-a')).toBe(false);
    expect(isRegexPoisoned(pattern, '', 'org-a', evil)).toBe(true);
    // shorter values are still tried
    expect(boundedRegexTest(pattern, '', 'aaaa', 100, 'org-a')).toBe(true);
    // another organization is not affected
    expect(isRegexPoisoned(pattern, '', 'org-b', evil)).toBe(false);
    expect(boundedRegexTest(pattern, '', 'aaaa'.repeat(10), 1000, 'org-b')).toBe(true);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + POISON_TTL_MS + 1000);
    expect(isRegexPoisoned(pattern, '', 'org-a', evil)).toBe(false);
    vi.useRealTimers();
  });

  it('is blocked for the same organization in the engine and in the package it comes from', () => {
    const slow = '^(b|bb)+$';
    const value = 'b'.repeat(40) + '!';
    const owned = { ...rule(sel({ 'a|re': slow })), organizationId: 'org-shared' };
    expect(isRegexPoisoned(slow, '', 'org-shared', value)).toBe(false);
    expect(SigmaDetectionEngine.matchRule(owned, { service: 's', level: 'info', message: 'm', metadata: { a: value } })).toBeNull();
    expect(isRegexPoisoned(slow, '', 'org-shared', value)).toBe(true);
    expect(isRegexPoisoned(slow, '', 'org-other', value)).toBe(false);
  });
});

describe('fields holding lists', () => {
  it('compares each element, and the joined text as before', () => {
    expect(match(sel({ g: 'b' }), { g: ['a', 'b'] })).toBe(true);
    expect(match(sel({ g: 'a,b' }), { g: ['a', 'b'] })).toBe(true);
    expect(match(sel({ 'g|startswith': 'b' }), { g: ['a', 'b'] })).toBe(true);
    expect(match(sel({ 'g|all': ['a', 'b'] }), { g: ['b', 'a'] })).toBe(true);
    expect(match(sel({ 'g|contains': 'z' }), { g: ['a', 'b'] })).toBe(false);
  });

  it('follows paths through lists of objects', () => {
    const event = { TargetResources: [{ modifiedProperties: [{ newValue: 'x' }, { newValue: 'TrustedCA' }] }] };
    expect(match(sel({ 'TargetResources.modifiedProperties.newValue|contains': 'trustedca' }), event)).toBe(true);
    expect(match(sel({ 'TargetResources.modifiedProperties.missing': null }), event)).toBe(true);
  });

  it('compares objects as JSON', () => {
    expect(match(sel({ 'r|contains': '"Status":"Suspended"' }), { r: { Versioning: { Status: 'Suspended' } } })).toBe(true);
    expect(match(sel({ 'r|contains': 'SYS_ADMIN' }), { r: [{ cap: 'SYS_ADMIN' }] })).toBe(true);
  });
});

describe('one bad log', () => {
  beforeEach(() => {
    rows.rules = [
      { id: 'r', title: 'boom', logsource: {}, detection: sel({ 'message|contains': 'boom' }), conversion_status: 'success', support_version: 1 },
      { id: 'kw', title: 'kw', logsource: {}, detection: { k: ['zzz'], condition: 'k' }, conversion_status: 'success', support_version: 1 },
    ];
  });

  const deep = () => {
    let value: any = { x: 1 };
    for (let i = 0; i < 6000; i++) value = { a: value };
    return value;
  };

  it('does not hide the other logs of its batch', async () => {
    const logs = [
      { service: 's', message: 'boom' },
      { service: 's', message: 'boom deep', metadata: deep() },
      { service: 's', message: 'quiet', metadata: { list: [deep()] } },
    ];
    const results = await SigmaDetectionEngine.evaluateBatch(logs, 'org');
    expect([...results.values()].map((r) => r.matched)).toEqual([true, true, false]);
  });

  it('cuts deep values out of matched_fields', () => {
    const hit = SigmaDetectionEngine.matchRule(rule(sel({ 'a|exists': true })), { message: 'm', metadata: { a: deep() } });
    expect(() => JSON.stringify(hit!.matchedFields)).not.toThrow();
  });
});

describe('keywords and pySigma spellings', () => {
  it('accepts |ignorecase, |multiline and |dotall', () => {
    for (const [modifier, value, text] of [
      ['ignorecase', 'EVIL', 'evil'],
      ['multiline', '^b', 'a\nb'],
      ['dotall', 'a.b', 'a\nb'],
    ]) {
      const detection = sel({ [`a|re|${modifier}`]: value });
      expect(checkRuleSupport(rule(detection)).supported).toBe(true);
      expect(match(detection, { a: text })).toBe(true);
    }
  });

  it('runs many keyword rules quickly', () => {
    const detection = { k: Array.from({ length: 200 }, (_, i) => `needle${i}`), condition: 'k' };
    const metadata = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, 'x'.repeat(200)]));
    expect(took(() => { for (let i = 0; i < 100; i++) match(detection, metadata); })).toBeLessThan(2000);
  });
});
