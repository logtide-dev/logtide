import { describe, expect, it } from 'vitest';
import { compileJsonFilters } from './json-path.js';
import { attributeTokenClauses } from './attribute-tokens.js';
import { buildSpanFilter, buildTraceFilter } from './apm-queries.js';
import { traceTotalsCanAnswer } from './trace-totals.js';
import type { MetadataFilter } from '../../core/types.js';

const num = (key: string, op: MetadataFilter['op'], value: string): MetadataFilter => ({ key, op, value, include_missing: false });
const RANGE = { from: new Date(0), to: new Date(10 * 3_600_000) };

describe('mongodb numeric attribute filters', () => {
  it('plain and dotted keys both go through $expr, never the native path', () => {
    for (const key of ['n', 'a.n', '$weird']) {
      const [clause] = compileJsonFilters([num(key, 'gt', '5')], 'attributes');
      expect(Object.keys(clause)).toEqual(['$expr']);
    }
  });

  it('excludes null before comparing, so lt and lte never match a value that is not a number', () => {
    const [clause] = compileJsonFilters([num('n', 'lt', '5')], 'attributes');
    const text = JSON.stringify(clause);
    expect(text).toContain('{"$ne":["$$d",null]}');
    expect(text).toContain('{"$lt":["$$d",5]}');
    // Conversions never raise: a refused one is null.
    expect(text).toContain('"onError":null');
  });

  it('the bound is a number in the pipeline, not text', () => {
    const [clause] = compileJsonFilters([num('n', 'gte', '1e2')], 'metadata');
    expect(JSON.stringify(clause)).toContain('{"$gte":["$$d",100]}');
  });

  it('refuses a bound that is not a plain decimal number', () => {
    for (const value of ['abc', '', '1e999', ' 5']) {
      expect(() => compileJsonFilters([num('n', 'gt', value)], 'metadata')).toThrow(RangeError);
    }
  });

  it('never uses the attribute tokens', () => {
    expect(attributeTokenClauses([num('n', 'gt', '5')], RANGE.from, RANGE.to)).toEqual([]);
    expect(buildSpanFilter({ projectId: 'p', ...RANGE, attributeFilters: [num('n', 'gt', '5')] }).$and).toHaveLength(1);
  });

  it('span duration comparisons use duration_us when it agrees with duration_ms', () => {
    const filter = buildSpanFilter({ projectId: 'p', ...RANGE, durationComparisons: [{ op: 'gt', value: 1.5 }, { op: 'lte', value: 20 }] });
    expect(filter.$and).toHaveLength(2);
    const text = JSON.stringify(filter.$and);
    expect(text).toContain('"$duration_us"');
    expect(text).toContain('"$gt":[');
    expect(text).toContain('1.5]');
    expect(filter.duration_ms).toBeUndefined();
  });

  it('trace comparisons are native range clauses on the summary', () => {
    const filter = buildTraceFilter({ projectId: 'p', ...RANGE, durationComparisons: [{ op: 'gte', value: 2.5 }], spanCountComparisons: [{ op: 'lt', value: 4 }] });
    expect(filter.$and).toEqual([{ duration_ms: { $gte: 2.5 } }, { span_count: { $lt: 4 } }]);
  });

  it('the hourly trace totals cannot answer comparisons', () => {
    expect(traceTotalsCanAnswer({ projectId: 'p', ...RANGE })).toBe(true);
    expect(traceTotalsCanAnswer({ projectId: 'p', ...RANGE, durationComparisons: [{ op: 'gt', value: 1 }] })).toBe(false);
    expect(traceTotalsCanAnswer({ projectId: 'p', ...RANGE, spanCountComparisons: [{ op: 'gt', value: 1 }] })).toBe(false);
  });
});
