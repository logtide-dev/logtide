import { describe, expect, it } from 'vitest';
import { compileJsonFilters } from './json-path.js';
import { buildSpanConditions, traceConditionParts } from './apm-queries.js';
import { totalsCanAnswer } from './trace-totals.js';
import type { MetadataFilter } from '../../core/types.js';

const num = (key: string, op: MetadataFilter['op'], value: string): MetadataFilter => ({ key, op, value, include_missing: false });
const RANGE = { from: new Date(0), to: new Date(10 * 3_600_000) };

describe('clickhouse numeric attribute filters', () => {
  it('parses only text of the decimal pattern, finite, and binds the bound', () => {
    const queryParams: Record<string, unknown> = {};
    const [condition] = compileJsonFilters([num('http.status', 'gte', '499.5')], 'attributes', queryParams, 'p_af');
    expect(condition).toContain('match(');
    expect(condition).toContain('isFinite(toFloat64OrNull(');
    expect(condition).toMatch(/>= \{p_afn0:Float64\}, 0\)$/);
    expect(queryParams.p_afn0).toBe(499.5);
    expect(queryParams.p_afx0).toBe('^-?[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$');
    expect(condition).not.toContain('499.5');
  });

  it('never adds the attribute index hint', () => {
    const queryParams: Record<string, unknown> = {};
    const [condition] = compileJsonFilters([num('n', 'lt', '3')], 'attributes', queryParams, 'p_af');
    expect(condition).not.toContain('p_afh');
    expect(Object.keys(queryParams).some((k) => k.startsWith('p_afh'))).toBe(false);
  });

  it('refuses a bound that is not a plain decimal number', () => {
    for (const value of ['abc', '', '1e999', ' 5', 'inf']) {
      expect(() => compileJsonFilters([num('n', 'gt', value)], 'metadata', {}, 'p')).toThrow(RangeError);
    }
  });

  it('span duration comparisons read duration_us when it agrees with duration_ms', () => {
    const queryParams: Record<string, unknown> = {};
    const conditions = buildSpanConditions({ projectId: 'p', ...RANGE, durationComparisons: [{ op: 'gt', value: 0.5 }, { op: 'lt', value: 9.999 }] }, queryParams);
    const real = conditions.filter((c) => c.includes('duration_us'));
    expect(real).toEqual([
      expect.stringMatching(/> \{p_sdc0:Float64\}$/),
      expect.stringMatching(/< \{p_sdc1:Float64\}$/),
    ]);
    expect(queryParams).toMatchObject({ p_sdc0: 0.5, p_sdc1: 9.999 });
  });

  it('trace comparisons are Float64 parameters', () => {
    const queryParams: Record<string, unknown> = {};
    const { common } = traceConditionParts({ projectId: 'p', ...RANGE, durationComparisons: [{ op: 'gte', value: 2.5 }], spanCountComparisons: [{ op: 'lte', value: 4 }] }, queryParams);
    expect(common).toContain(`toFloat64(toUInt64(greatest(0, dateDiff('millisecond', start_time, end_time)))) >= {p_tdc0:Float64}`);
    expect(common).toContain('toFloat64(span_count) <= {p_tsc0:Float64}');
    expect(queryParams).toMatchObject({ p_tdc0: 2.5, p_tsc0: 4 });
  });

  it('the hourly trace totals cannot answer comparisons', () => {
    expect(totalsCanAnswer({ projectId: 'p', ...RANGE })).toBe(true);
    expect(totalsCanAnswer({ projectId: 'p', ...RANGE, durationComparisons: [{ op: 'gt', value: 1 }] })).toBe(false);
    expect(totalsCanAnswer({ projectId: 'p', ...RANGE, spanCountComparisons: [{ op: 'gt', value: 1 }] })).toBe(false);
  });
});
