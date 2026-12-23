import { describe, it, expect } from 'vitest';
import { parseAttrFilters } from '../../../modules/traces/attr-filters.js';

describe('parseAttrFilters', () => {
  it('returns an empty list for undefined and blank input', () => {
    expect(parseAttrFilters(undefined)).toEqual({ ok: true, filters: [] });
    expect(parseAttrFilters('')).toEqual({ ok: true, filters: [] });
    expect(parseAttrFilters('   ')).toEqual({ ok: true, filters: [] });
  });

  it('maps equals, not_equals, contains, exists, in and not_in to metadata filters', () => {
    const res = parseAttrFilters(
      'http.method:GET -http.status_code:500 http.route:(a OR b) -env:(x OR y) region:*eu* user.id:*'
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.filters).toHaveLength(6);
    expect(res.filters[0]).toMatchObject({ key: 'http.method', op: 'equals', value: 'GET' });
    expect(res.filters[1]).toMatchObject({
      key: 'http.status_code',
      op: 'not_equals',
      value: '500',
      include_missing: true,
    });
    expect(res.filters[2]).toMatchObject({ key: 'http.route', op: 'in', values: ['a', 'b'] });
    expect(res.filters[3]).toMatchObject({ key: 'env', op: 'not_in', values: ['x', 'y'], include_missing: true });
    expect(res.filters[4]).toMatchObject({ key: 'region', op: 'contains', value: 'eu' });
    expect(res.filters[5]).toMatchObject({ key: 'user.id', op: 'exists' });
  });

  it('rejects free text with its position', () => {
    const res = parseAttrFilters('timeout');
    expect(res).toMatchObject({ ok: false, position: 0 });
    const res2 = parseAttrFilters('http.method:GET timeout');
    expect(res2).toMatchObject({ ok: false, position: 16 });
  });

  it('rejects built-in keys such as service:api', () => {
    const res = parseAttrFilters('http.method:GET service:api');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('service and operation filters');
    expect(res.position).toBe(16);
  });

  it('rejects more than 10 clauses', () => {
    const attr = Array.from({ length: 11 }, (_, i) => `k${i}:v`).join(' ');
    const res = parseAttrFilters(attr);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.position).toBe(0);
  });

  it('reports an unbalanced quote with a position', () => {
    const res = parseAttrFilters('x:"unclosed');
    expect(res).toMatchObject({ ok: false, position: 2 });
  });
});

describe('parseAttrFilters comparisons', () => {
  it('maps a comparison on an attribute to a numeric filter', () => {
    const res = parseAttrFilters('http.response.status_code:>=500 http.response.status_code:<600', 'trace');
    expect(res).toMatchObject({ ok: true });
    if (!res.ok) return;
    expect(res.filters).toMatchObject([
      { key: 'http.response.status_code', op: 'gte', value: '500', include_missing: false },
      { key: 'http.response.status_code', op: 'lt', value: '600', include_missing: false },
    ]);
    expect(res.durationComparisons).toBeUndefined();
  });

  it('turns duration and spans comparisons into trace comparisons', () => {
    const res = parseAttrFilters('duration:>500ms duration:<=2s spans:>3 spans:<10', 'trace');
    expect(res).toEqual({
      ok: true,
      filters: [],
      durationComparisons: [
        { op: 'gt', value: 500 },
        { op: 'lte', value: 2000 },
      ],
      spanCountComparisons: [
        { op: 'gt', value: 3 },
        { op: 'lt', value: 10 },
      ],
    });
  });

  it('reads a bare duration as milliseconds and every unit', () => {
    const value = (q: string) => {
      const r = parseAttrFilters(q, 'span');
      return r.ok ? r.durationComparisons?.[0].value : r;
    };
    expect(value('duration:>500')).toBe(500);
    expect(value('duration:>1.5s')).toBe(1500);
    expect(value('duration:>2m')).toBe(120000);
    expect(value('duration:>1h')).toBe(3600000);
    expect(value('duration:>250us')).toBe(0.25);
    expect(value('duration:>1000000ns')).toBe(1);
  });

  it('keeps duration and spans with other operators as attributes', () => {
    const res = parseAttrFilters('duration:5 spans:x -duration:7 spans:*', 'trace');
    expect(res).toMatchObject({ ok: true });
    if (!res.ok) return;
    expect(res.filters.map((f) => [f.key, f.op])).toEqual([
      ['duration', 'equals'],
      ['spans', 'equals'],
      ['duration', 'not_equals'],
      ['spans', 'exists'],
    ]);
    expect(res.durationComparisons).toBeUndefined();
    expect(res.spanCountComparisons).toBeUndefined();
  });

  it('refuses spans on span surfaces with a position', () => {
    const res = parseAttrFilters('a:b spans:>3', 'span');
    expect(res).toMatchObject({ ok: false, position: 4 });
    expect(parseAttrFilters('spans:>3', 'span')).toMatchObject({ ok: false, error: expect.stringContaining('spans') });
  });

  it('refuses units outside duration, and on the generic surface', () => {
    expect(parseAttrFilters('http.status:>5ms', 'trace')).toMatchObject({ ok: false, position: 14 });
    expect(parseAttrFilters('duration:>5ms')).toMatchObject({ ok: false, position: 11 });
    expect(parseAttrFilters('duration:>5ms', 'trace')).toMatchObject({ ok: true });
  });

  it('keeps duration and spans comparisons as plain attributes on the generic surface', () => {
    const res = parseAttrFilters('duration:>5 spans:>3');
    expect(res).toMatchObject({ ok: true });
    if (!res.ok) return;
    expect(res.filters.map((f) => [f.key, f.op])).toEqual([['duration', 'gt'], ['spans', 'gt']]);
  });

  it('reports grammar errors with their position', () => {
    expect(parseAttrFilters('a:b duration:>x', 'trace')).toMatchObject({ ok: false, position: 14 });
    expect(parseAttrFilters('-spans:>3', 'trace')).toMatchObject({ ok: false, error: expect.stringContaining('spans:<=3') });
    expect(parseAttrFilters('spans > 3', 'trace')).toMatchObject({ ok: false, position: 0 });
  });
});

describe('parseAttrFilters and the log search syntax', () => {
  it.each([
    ['(http.method:GET)', 0],
    ['a:1 -(b:2)', 5],
    ['path:~("x")', 0],
  ])('refuses %j clearly', (attr, position) => {
    expect(parseAttrFilters(attr)).toEqual({
      ok: false,
      error: 'Groups and regex are not supported here, use key:value clauses',
      position,
    });
  });

  it('does not suggest groups for an OR across attributes', () => {
    expect(parseAttrFilters('a:1 OR b:2')).toEqual({
      ok: false,
      error: 'OR can only join values of one field, use key:(a OR b)',
      position: 4,
    });
  });
});
