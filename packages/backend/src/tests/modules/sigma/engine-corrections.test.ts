import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../database/connection.js', () => ({ db: {} }));

import { SigmaDetectionEngine } from '../../../modules/sigma/detection-engine.js';

const rule = (detection: Record<string, unknown>) =>
  ({ id: 'r', title: 't', level: 'medium', status: 'stable', logsource: {}, detection }) as any;

const match = (detection: Record<string, unknown>, metadata: Record<string, unknown> = {}, message = 'hello') =>
  SigmaDetectionEngine.matchRule(rule(detection), { service: 's', level: 'info', message, metadata }) !== null;

const sel = (selection: unknown, condition: unknown = 'sel') => ({ sel: selection, condition });

describe('engine corrections', () => {
  it('reads a list of maps as alternatives', () => {
    const d = sel([{ a: 'x' }, { b: 'y', c: 'z' }]);
    expect(match(d, { a: 'x' })).toBe(true);
    expect(match(d, { b: 'y', c: 'z' })).toBe(true);
    expect(match(d, { b: 'y' })).toBe(false);
  });

  it('matches null on a missing or null field only', () => {
    const d = { sel: { a: 'x' }, filter: { b: null }, condition: 'sel and filter' };
    expect(match(d, { a: 'x' })).toBe(true);
    expect(match(d, { a: 'x', b: null })).toBe(true);
    expect(match(d, { a: 'x', b: '' })).toBe(false);
    expect(match(d, { a: 'x', b: 'no' })).toBe(false);
  });

  it('applies wildcards and |all to keywords', () => {
    expect(match(sel(['Trojan*FOUND']), {}, 'x: trojan.a found')).toBe(true);
    expect(match(sel(['cmd?.exe']), {}, 'run cmd1.exe now')).toBe(true);
    expect(match(sel({ '|all': ['alpha', 'beta'] }), {}, 'beta then alpha')).toBe(true);
    expect(match(sel({ '|all': ['alpha', 'beta'] }), {}, 'alpha only')).toBe(false);
  });

  it('searches keywords in lists and nested values, and accepts numbers', () => {
    expect(match(sel(['evil']), { tags: ['a', 'evil'] })).toBe(true);
    expect(match(sel([4688]), {}, 'EventID 4688')).toBe(true);
  });

  it('applies wildcards inside contains, startswith and endswith', () => {
    expect(match(sel({ 'a|contains': 'ab*ef' }), { a: 'xx abcdef yy' })).toBe(true);
    expect(match(sel({ 'a|startswith': 'a?c' }), { a: 'abcdef' })).toBe(true);
    expect(match(sel({ 'a|endswith': 'd*f' }), { a: 'abcdef' })).toBe(true);
    expect(match(sel({ 'a|endswith': 'd*f' }), { a: 'abcdefg' })).toBe(false);
  });

  it('reads escaped wildcards and backslashes', () => {
    expect(match(sel({ a: 'a\\*b' }), { a: 'a*b' })).toBe(true);
    expect(match(sel({ a: 'a\\*b' }), { a: 'axxb' })).toBe(false);
    expect(match(sel({ a: 'why\\?' }), { a: 'why?' })).toBe(true);
    expect(match(sel({ a: 'why\\?' }), { a: 'whyx' })).toBe(false);
    // two backslashes in the rule are one in the value
    expect(match(sel({ 'a|contains': 'C:\\\\Temp' }), { a: 'C:\\Temp\\x' })).toBe(true);
    // four backslashes are two
    expect(match(sel({ a: '\\\\\\\\srv' }), { a: '\\\\srv' })).toBe(true);
    // escaped backslash then a real wildcard
    expect(match(sel({ a: 'c:\\\\*' }), { a: 'c:\\anything' })).toBe(true);
    // a plain backslash stays
    expect(match(sel({ a: 'c:\\temp' }), { a: 'C:\\TEMP' })).toBe(true);
  });

  it('does not take long to fail a pattern full of wildcards', () => {
    const started = Date.now();
    expect(match(sel({ a: '*a*a*a*a*a*a*a*a*a*a*a*a*b' }), { a: 'a'.repeat(5000) })).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('finds selections whose name has capitals', () => {
    const d = { Selection_A: { a: 'x' }, FILTER: { b: 'y' }, condition: 'Selection_A and not FILTER' };
    expect(match(d, { a: 'x' })).toBe(true);
    expect(match(d, { a: 'x', b: 'y' })).toBe(false);
    expect(match({ Sel_1: { a: 'x' }, condition: '1 of Sel_*' }, { a: 'x' })).toBe(true);
    // a condition written with other capitals still finds the selection
    expect(match({ selection: { a: 'x' }, condition: 'Selection' }, { a: 'x' })).toBe(true);
  });

  it('leaves identifiers starting with an underscore out of "them"', () => {
    expect(match({ a: { f: '1' }, _b: { g: '2' }, condition: 'all of them' }, { f: '1' })).toBe(true);
    expect(match({ a: { f: '1' }, _b: { g: '2' }, condition: '1 of them' }, { g: '2' })).toBe(false);
  });

  it('joins a list of conditions with or', () => {
    const d = { a: { f: '1' }, b: { g: '2' }, condition: ['a', 'b'] };
    expect(match(d, { g: '2' })).toBe(true);
    expect(match(d, {})).toBe(false);
  });

  it('matches cidr on IPv4 and IPv6', () => {
    const v6 = sel({ 'ip|cidr': '2001:db8::/32' });
    expect(match(v6, { ip: '2001:DB8:1::5' })).toBe(true);
    expect(match(v6, { ip: '2001:db9::5' })).toBe(false);
    expect(match(sel({ 'ip|cidr': '10.0.0.0/8' }), { ip: '::ffff:10.1.1.1' })).toBe(true);
    expect(match(sel({ 'ip|cidr': '10.0.0.0/8' }), { ip: '010.001.001.001' })).toBe(true);
    expect(match(sel({ 'ip|cidr': 'fe80::/10' }), { ip: 'fe80::1%eth0' })).toBe(true);
    expect(match(sel({ 'ip|cidr': '10.0.0.0/8' }), { ip: 'not an address' })).toBe(false);
  });

  it('matches regular expressions case sensitively unless |i', () => {
    expect(match(sel({ 'a|re': 'Evil' }), { a: 'evil' })).toBe(false);
    expect(match(sel({ 'a|re|i': 'Evil' }), { a: 'evil' })).toBe(true);
    expect(match(sel({ 'a|re': '(?i)Evil' }), { a: 'evil' })).toBe(true);
    expect(match(sel({ 'a|re|s': 'a.b' }), { a: 'a\nb' })).toBe(true);
    expect(match(sel({ 'a|re': 'a.b' }), { a: 'a\nb' })).toBe(false);
    expect(match(sel({ 'a|re|m': '^b' }), { a: 'a\nb' })).toBe(true);
  });

  it('supports cased, exists on null values and empty numbers', () => {
    expect(match(sel({ 'a|cased|contains': 'PowerShell' }), { a: 'run powershell' })).toBe(false);
    expect(match(sel({ 'a|cased|contains': 'PowerShell' }), { a: 'run PowerShell' })).toBe(true);
    expect(match(sel({ 'a|exists': true }), { a: null })).toBe(true);
    expect(match(sel({ 'a|exists': false }), {})).toBe(true);
    expect(match(sel({ 'a|lt': 5 }), { a: '' })).toBe(false);
  });

  it('does not read object prototype members as fields', () => {
    expect(match(sel({ constructor: null }), {})).toBe(true);
  });

  it('reports matched fields behind modifiers and lists of maps', () => {
    const hit = SigmaDetectionEngine.matchRule(
      rule({ sel: [{ 'a|contains': 'x' }, { 'b|endswith|all': ['y'] }], kw: { '|all': ['hello'] }, condition: 'sel and kw' }),
      { service: 's', level: 'info', message: 'hello', metadata: { a: 'xx', b: 'zy' } }
    );
    expect(hit?.matchedFields).toEqual({ a: 'xx', b: 'zy' });
  });

  it('counts a rule that cannot be evaluated instead of dropping it silently', () => {
    const errors: Array<[string, string]> = [];
    const hit = SigmaDetectionEngine.matchRule(
      rule(sel({ a: 'x' }, 'sel | count() > 5')),
      { service: 's', message: 'm', metadata: { a: 'x' } },
      undefined,
      (id, message) => errors.push([id, message])
    );
    expect(hit).toBeNull();
    expect(errors).toEqual([['r', expect.stringContaining('condition')]]);
  });
});
