import { describe, it, expect, vi } from 'vitest';
import yaml from 'js-yaml';

vi.mock('../../../database/connection.js', () => ({ db: {} }));

import { mayAlertLess, planRuleUpgrade, withoutCount } from '../../../modules/sigma/rule-upgrade.js';
import { SigmaDetectionEngine } from '../../../modules/sigma/detection-engine.js';
import { SigmaFieldMatcher } from '../../../modules/sigma/field-matcher.js';

/** Rules people wrote: what fired before the upgrade must still fire. */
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

const fires = (detection: Record<string, unknown>, metadata: Record<string, unknown>, message = 'm') =>
  SigmaDetectionEngine.matchRule(
    { id: 'r', title: 't', level: 'high', status: 'stable', logsource: {}, detection } as any,
    { service: 's', level: 'info', message, metadata }
  ) !== null;

const sel = (selection: unknown, condition = 'sel') => ({ sel: selection, condition });

describe('customer rules keep firing', () => {
  it.each([
    ['a path ending in \\*', sel({ Image: 'C:\\Users\\*' }), { Image: 'C:\\Users\\bob\\evil.exe' }, 'm'],
    ['a wildcard list', sel({ Image: ['*\\Temp\\*'] }), { Image: 'C:\\Windows\\Temp\\x.exe' }, 'm'],
    ['contains with a JSON escaped path', sel({ 'message|contains': 'C:\\\\Users\\\\bob' }), {}, '{"path":"C:\\\\Users\\\\bob\\\\x.exe"}'],
    ['startswith a UNC path', sel({ 'Image|startswith': '\\\\srv' }), { Image: '\\\\srv\\share\\x.exe' }, 'm'],
    ['an exact UNC path', sel({ Path: '\\\\srv\\share' }), { Path: '\\\\srv\\share' }, 'm'],
    ['a keyword with double backslashes', { kw: ['C:\\\\Windows'], condition: 'kw' }, {}, '{"p":"C:\\\\Windows"}'],
    ['contains with \\?', sel({ 'message|contains': 'q=\\?x' }), {}, 'GET q=\\?x'],
    ['contains a literal asterisk', sel({ 'a|contains': 'a*b' }), { a: 'xa*by' }, 'm'],
    ['null in a list', sel({ user: ['root', null] }), { user: 'root' }, 'm'],
    ['contains before base64', sel({ 'c|contains|base64': 'whoami' }), { c: `xx${Buffer.from('whoami').toString('base64')}` }, 'm'],
    ['underscore selections in "them"', { _a: { x: '1' }, b: { y: '2' }, condition: '1 of them' }, { x: '1' }, 'm'],
    ['exists false on a null field', sel({ 'user|exists': false, a: 'b' }), { user: null, a: 'b' }, 'm'],
    ['exists written as text', sel({ 'user|exists': 'true', a: 'b' }), { a: 'b' }, 'm'],
    ['exists true beside the same field', sel({ a: 'b', 'a|exists': true }), { a: 'b' }, 'm'],
    ['an undefined selection after or', sel({ a: 'b' }, 'sel or other'), { a: 'b' }, 'm'],
    ['an undefined filter', sel({ a: 'b' }, 'sel and not 1 of filter*'), { a: 'b' }, 'm'],
    ['an undefined selection beside "all of them"', sel({ a: 'b' }, 'all of them or nothing'), { a: 'b' }, 'm'],
    ['an empty extra selection', { sel: { a: 'b' }, x: {}, condition: 'sel or x' }, { a: 'b' }, 'm'],
    ['|cased, which was ignored', sel({ 'a|cased': 'Evil' }), { a: 'evil' }, 'm'],
    ['|re|ignorecase', sel({ 'a|re|ignorecase': 'EVIL' }), { a: 'evil' }, 'm'],
    ['two comparators, the last one counting', sel({ 'a|contains|startswith': 'ev' }), { a: 'evil' }, 'm'],
    ['|equals, which was ignored', sel({ 'a|equals': 'b' }), { a: 'b' }, 'm'],
    ['|Contains, which was ignored', sel({ 'a|Contains': 'ev' }), { a: 'ev' }, 'm'],
    ['|neq, which was ignored', sel({ 'a|neq': 'b' }), { a: 'b' }, 'm'],
    ['an unknown modifier beside the same field', sel({ a: 'b', 'a|equals': 'b' }), { a: 'b' }, 'm'],
    ['an unknown modifier before a comparator', sel({ 'a|equals|contains': 'v' }), { a: 'evil' }, 'm'],
    ['|re|m, whose flag was ignored', sel({ 'a|re|m': '^ev' }), { a: 'EVil' }, 'm'],
  ])('%s', (_name, detection, metadata, message) => {
    const upgraded = plan(detection as Record<string, unknown>);
    expect(upgraded.support).toEqual({ supported: true, problems: [] });
    expect(fires(upgraded.detection, metadata as Record<string, unknown>, message as string)).toBe(true);
  });

  it('keeps "exists: true" from matching a null field', () => {
    const upgraded = plan({ a: { x: '1' }, f: { 'user|exists': true }, condition: 'a and not f' });
    expect(fires(upgraded.detection, { x: '1', user: null })).toBe(true);
    expect(fires(upgraded.detection, { x: '1', user: 'bob' })).toBe(false);
  });

  it('leaves a translated rule loud when it answers as before', () => {
    expect(plan(sel({ Image: 'C:\\Temp\\x\\\\y' })).quiet).toBe(false);
    expect(plan(sel({ 'a|contains': 'x*y' })).quiet).toBe(false);
    expect(plan(sel({ 'a|re': 'Evil' })).quiet).toBe(false);
  });

  it('translates an edited detection pack rule too, not an untouched one', () => {
    const edited = plan(sel({ 'a|re': 'EVIL' }), { sigma_id: 'pack-auth-security-x', raw_yaml: 'detection: {}' });
    expect(fires(edited.detection, { a: 'evil' })).toBe(true);
    const untouched = plan(sel({ a: 'x' }), { sigma_id: 'pack-auth-security-x' });
    expect(untouched.detection).toEqual(sel({ a: 'x' }));
  });

  it('writes the translation into the rule text', () => {
    const raw = "title: T\nlogsource: {product: any}\ndetection:\n  sel:\n    Image: 'C:\\Users\\*'\n  condition: sel or other\n";
    const upgraded = plan(sel({ Image: 'C:\\Users\\*' }, 'sel or other'), { raw_yaml: raw });
    const written = yaml.load(upgraded.rawYaml!) as any;
    expect(written.title).toBe('T');
    expect(written.detection).toEqual(upgraded.detection);
    expect(upgraded.rawYaml!.startsWith('# ')).toBe(true);
  });

  it('does not translate twice', () => {
    const once = plan(sel({ Image: 'a\\*' }));
    const again = plan(once.detection, { support_version: 0 });
    expect(again.detection).toEqual(once.detection);
  });

  it('answers as the old matcher did on random values with escapes and wildcards', () => {
    // What 1.9.3 did: a regular expression for plain values, plain text otherwise.
    const old = (text: string, value: string, modifier: string) => {
      const t = text.toLowerCase();
      const v = value.toLowerCase();
      if (modifier === 'contains') return t.includes(v);
      if (modifier === 'startswith') return t.startsWith(v);
      if (modifier === 'endswith') return t.endsWith(v);
      if (!v.includes('*') && !v.includes('?')) return t === v;
      const source = v.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
      return new RegExp(`^${source}$`, 'i').test(text);
    };
    const alphabet = ['\\', '\\', '*', '?', 'a', 'b', 'C', ':'];
    let seed = 5;
    const random = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
    const word = (n: number) => Array.from({ length: 1 + random(n) }, () => alphabet[random(alphabet.length)]).join('');
    const different: unknown[] = [];
    for (let i = 0; i < 4000; i++) {
      const value = word(5);
      const text = random(2)
        ? word(3) + value + word(3)
        : random(2)
          ? value.replace(/\*/g, () => word(3)).replace(/\?/g, 'b')
          : value;
      for (const modifier of ['', 'contains', 'startswith', 'endswith']) {
        const key = modifier ? `f|${modifier}` : 'f';
        const translated = plan(sel({ [key]: value })).detection.sel;
        const now = SigmaFieldMatcher.matchSelection({ f: text }, translated);
        if (now !== old(text, value, modifier)) different.push([modifier, value, text]);
      }
    }
    expect(different.slice(0, 5)).toEqual([]);
  });
});

describe('new rules with a modifier that does not exist', () => {
  it.each([
    ['a|equals', 'Remove it'],
    ['a|Contains', 'use |contains'],
    ['a|foo', 'Remove it, or use one of'],
    ['a|neq', 'and not'],
  ])('refuses %s and says what to write', (key, advice) => {
    const fresh = plan(sel({ [key]: 'b' }), { support_version: 0 });
    expect(fresh.support.supported).toBe(false);
    expect(fresh.support.problems[0].message).toContain(advice);
    expect(fresh.detection).toEqual(sel({ [key]: 'b' }));
  });
});

describe('filters that may now exclude more', () => {
  it('names the condition of a "not" on a field that may hold a list', () => {
    const condition = 'selection and not filter';
    const detection = { selection: { EventID: 1 }, filter: { groups: 'admins' }, condition };
    expect(mayAlertLess(detection)).toBe(condition);
    expect(mayAlertLess({ ...detection, condition: 'selection and not 1 of filt*' })).toBe(
      'selection and not 1 of filt*'
    );
    expect(mayAlertLess({ a: { x: 1 }, k: ['word'], condition: 'a and not k' })).toBe('a and not k');
  });

  it('says nothing without such a filter', () => {
    expect(mayAlertLess({ a: { x: 1 }, b: { y: 1 }, condition: 'a and b' })).toBeNull();
    expect(mayAlertLess({ a: { x: 1 }, f: { 'message|contains': 'ok' }, condition: 'a and not f' })).toBeNull();
  });
});

describe('counts and time windows', () => {
  it.each([
    ['count()', sel({ a: 'b' }, 'sel | count() > 5')],
    ['timeframe', { sel: { a: 'b' }, timeframe: '5m', condition: 'sel' }],
  ])('keeps a rule with %s running, marked, and not supported', (_name, detection) => {
    const upgraded = plan(detection);
    expect(upgraded.ignoresCount).toBe(true);
    expect(upgraded.support.supported).toBe(false);
    expect(upgraded.support.problems.map((p) => p.code)).toEqual(['ignores_count']);
    // the stored rule keeps what its author wrote
    expect(upgraded.detection).toEqual(detection);
    expect(fires(withoutCount(upgraded.detection), { a: 'b' })).toBe(true);
  });

  it('refuses the same rule when it is new', () => {
    const fresh = plan(sel({ a: 'b' }, 'sel | count() > 5'), { support_version: 0 });
    expect(fresh.ignoresCount).toBe(false);
    expect(fresh.support.problems.map((p) => p.code)).toEqual(['aggregation']);
  });

  it('does not keep what never fired', () => {
    expect(plan(sel({ a: 'b' }, 'sel|count()>5')).ignoresCount).toBe(false);
    expect(plan(sel({ a: 'b' }, 'sel | count() > 5'), { conversion_status: 'failed' }).ignoresCount).toBe(false);
  });
});

describe('synced rules whose result changes', () => {
  const synced = (logsource: Record<string, unknown>, detection: Record<string, unknown>) =>
    plan(detection, { sigmahq_path: 'rules/x.yml', sigma_id: 'x', logsource });

  it('quiets cloud rules, whose logs hold lists', () => {
    expect(synced({ product: 'azure', service: 'auditlogs' }, sel({ a: 'b' })).quiet).toBe(true);
    expect(synced({ product: 'linux' }, sel({ a: 'b' })).quiet).toBe(false);
  });

  it('quiets a wildcard that now crosses line breaks', () => {
    expect(synced({ product: 'linux' }, sel({ a: 'x*y' })).quiet).toBe(true);
    expect(plan(sel({ a: 'x?y' })).quiet).toBe(true);
    expect(synced({ product: 'linux' }, sel({ a: 'xy' })).quiet).toBe(false);
    // written against the old engine, the same value is a backslash and then anything
    expect(plan(sel({ a: 'x\\*y' })).quiet).toBe(true);
  });
});
