import { describe, it, expect } from 'vitest';
import { parseCompareParams, withCompareFilters } from './compare-url';

const q = (s: string) => new URLSearchParams(s);

describe('parseCompareParams', () => {
  it('reads ids, project and the two filters', () => {
    expect(parseCompareParams(q('a=t1&b=t2&project=p1&changed=1&errors=1'))).toEqual({
      a: 't1',
      b: 't2',
      project: 'p1',
      changed: true,
      errors: true,
    });
  });

  it('defaults to empty values and filters off', () => {
    expect(parseCompareParams(q(''))).toEqual({ a: '', b: '', project: '', changed: false, errors: false });
  });

  it('only 1 turns a filter on', () => {
    const p = parseCompareParams(q('changed=true&errors=0'));
    expect(p.changed).toBe(false);
    expect(p.errors).toBe(false);
  });

  it('accepts projectId as the project like the detail page', () => {
    expect(parseCompareParams(q('projectId=p9')).project).toBe('p9');
  });
});

describe('withCompareFilters', () => {
  it('writes the filters, drops them when off and keeps every other param', () => {
    const base = new URL('http://x/dashboard/traces/compare?a=t1&b=t2&project=p1&foo=bar');
    expect(withCompareFilters(base, { changed: true, errors: false })).toBe(
      '/dashboard/traces/compare?a=t1&b=t2&project=p1&foo=bar&changed=1'
    );
    const on = new URL('http://x/dashboard/traces/compare?a=t1&changed=1&errors=1');
    expect(withCompareFilters(on, { changed: false, errors: true })).toBe('/dashboard/traces/compare?a=t1&errors=1');
    expect(withCompareFilters(on, { changed: false, errors: false })).toBe('/dashboard/traces/compare?a=t1');
  });
});
