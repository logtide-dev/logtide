import { describe, it, expect } from 'vitest';
import { validateAttr, removeAttrChip } from './attr';

describe('validateAttr', () => {
  it('accepts blank input', () => {
    expect(validateAttr('')).toEqual({ ok: true, chips: [], error: '', position: 0 });
    expect(validateAttr(undefined)).toEqual({ ok: true, chips: [], error: '', position: 0 });
  });

  it('returns one chip per clause with negation and quotes kept', () => {
    const r = validateAttr('http.method:GET -http.status_code:500 http.route:"/a b/x"');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.chips.map((c) => c.text)).toEqual([
        'http.method:GET',
        '-http.status_code:500',
        'http.route:"/a b/x"',
      ]);
    }
  });

  it('rejects free text with its position', () => {
    const r = validateAttr('http.method:GET timeout');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.position).toBe(16);
  });

  it('rejects built-in keys', () => {
    const r = validateAttr('service:api');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/built-in/);
  });

  it('rejects an unbalanced quote', () => {
    expect(validateAttr('a.b:"oops').ok).toBe(false);
  });

  it('removeAttrChip drops one clause and keeps the rest', () => {
    const attr = 'a:1 b:"x y" c:3';
    const r = validateAttr(attr);
    if (!r.ok) throw new Error('expected ok');
    expect(removeAttrChip(attr, r.chips[1])).toBe('a:1 c:3');
    expect(removeAttrChip(attr, r.chips[0])).toBe('b:"x y" c:3');
    expect(removeAttrChip('a:1', r.chips[0])).toBe('');
  });
});

describe('validateAttr comparisons', () => {
  it('makes one chip per comparison, with units on duration only', () => {
    const r = validateAttr('duration:>500ms spans:>=3 http.status:<600');
    expect(r.ok).toBe(true);
    expect(r.chips.map((c) => c.text)).toEqual(['duration:>500ms', 'spans:>=3', 'http.status:<600']);
    expect(validateAttr('http.status:>5ms')).toMatchObject({ ok: false, position: 14 });
  });

  it('refuses spans on span surfaces with its position', () => {
    expect(validateAttr('a:b spans:>3', 'span')).toMatchObject({ ok: false, position: 4 });
    expect(validateAttr('spans:x duration:>5s', 'span').ok).toBe(true);
    expect(validateAttr('spans:>3', 'trace').ok).toBe(true);
  });

  it('keeps negated comparisons an error with the opposite operator', () => {
    expect(validateAttr('-duration:>5')).toMatchObject({ ok: false, error: expect.stringContaining('duration:<=5') });
  });
});

describe('validateAttr with groups and regex', () => {
  it.each(['(a:1) OR (b:2)', '-(a:1)', 'a:~("x")', '~("x")', 'a:1 (b:2)'])('refuses %j', (attr) => {
    const res = validateAttr(attr);
    expect(res.ok).toBe(false);
    expect(res.error).toBe('Groups and regex are not supported here, use key:value clauses');
  });

  it('says how OR can be used', () => {
    expect(validateAttr('a:1 OR b:2')).toMatchObject({
      ok: false,
      error: 'OR can only join values of one field, use key:(a OR b)',
      position: 4,
    });
  });
});
