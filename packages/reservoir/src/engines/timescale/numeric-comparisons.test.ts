import { describe, expect, it } from 'vitest';
import { compileJsonFilters, numericValueExpr } from './json-path.js';
import { buildSpanConditions, buildTraceConditions } from './apm-queries.js';
import { spanTotalsScope } from './span-totals.js';
import { traceTotalsScope } from './trace-totals.js';
import type { MetadataFilter } from '../../core/types.js';

const num = (key: string, op: MetadataFilter['op'], value: string): MetadataFilter => ({ key, op, value, include_missing: false });
const RANGE = { from: new Date(0), to: new Date(10 * 3_600_000) };

describe('timescale numeric attribute filters', () => {
  it('binds the key and the bound, and casts only inside CASE branches', () => {
    const { conditions, values } = compileJsonFilters([num('http.status', 'gte', '499.5')], 'attributes', 1);
    expect(values).toEqual([['http.status', 'http', 'status'], 499.5]);
    expect(conditions).toHaveLength(1);
    expect(conditions[0]).toMatch(/>= \$2::float8\)$/);
    expect(conditions[0]).not.toContain('499.5');
    // The cast of a number or a decimal string sits in a branch chosen by jsonb_typeof, then by the pattern.
    const expr = numericValueExpr('attributes->$1');
    expect(expr.startsWith("CASE jsonb_typeof(attributes->$1) WHEN 'number'")).toBe(true);
    expect(expr).toContain("WHEN 'string' THEN CASE WHEN (attributes->$1 #>> '{}') ~ '^-?[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$'");
    expect(expr).not.toMatch(/ AND .*::numeric/);
  });

  it('never touches the equality index, whatever the column', () => {
    for (const column of ['attributes', 'resource_attributes', 'metadata'] as const) {
      const { conditions } = compileJsonFilters([num('n', 'lt', '1')], column, 1);
      expect(conditions[0]).not.toContain('attribute_tokens');
      expect(conditions[0]).not.toContain('@>');
    }
  });

  it('every operator maps to its SQL operator', () => {
    const ops = { gt: '>', gte: '>=', lt: '<', lte: '<=' } as const;
    for (const [op, sql] of Object.entries(ops)) {
      expect(compileJsonFilters([num('n', op as 'gt', '1')], 'metadata', 1).conditions[0]).toMatch(new RegExp(` ${sql} \\$2::float8\\)$`));
    }
  });

  it('refuses a bound that is not a plain decimal number', () => {
    for (const value of ['abc', '', '1e999', ' 5', 'NaN', '0x1']) {
      expect(() => compileJsonFilters([num('n', 'gt', value)], 'metadata', 1)).toThrow(RangeError);
    }
    expect(() => compileJsonFilters([{ key: 'n', op: 'gt', include_missing: false }], 'metadata', 1)).toThrow(RangeError);
  });

  it('span duration comparisons use the microseconds when they agree, bound as float8', () => {
    const { conditions, values } = buildSpanConditions({ projectId: 'p', ...RANGE, durationComparisons: [{ op: 'gt', value: 1.5 }, { op: 'lte', value: 20 }] }, 1);
    const real = conditions.filter((c) => c.includes('duration_us'));
    expect(real).toHaveLength(2);
    expect(real[0]).toMatch(/abs\(duration_us::float8 \/ 1000 - duration_ms\) < 1/);
    expect(real[0]).toMatch(/> \$\d+::float8$/);
    expect(real[1]).toMatch(/<= \$\d+::float8$/);
    expect(values).toEqual(expect.arrayContaining([1.5, 20]));
    expect(conditions.join(' ')).not.toContain('1.5');
  });

  it('trace duration and span count comparisons are bound', () => {
    const { conditions, values } = buildTraceConditions({ projectId: 'p', ...RANGE, durationComparisons: [{ op: 'gte', value: 2.5 }], spanCountComparisons: [{ op: 'lt', value: 4 }] }, 1, 'public');
    expect(conditions).toContain(`duration_ms::float8 >= $${values.indexOf(2.5) + 1}::float8`);
    expect(conditions).toContain(`span_count::float8 < $${values.indexOf(4) + 1}::float8`);
  });

  it('precomputed totals cannot answer comparisons', () => {
    const wide = { projectId: 'p', ...RANGE };
    expect(spanTotalsScope(wide)).not.toBeNull();
    expect(spanTotalsScope({ ...wide, durationComparisons: [{ op: 'gt', value: 1 }] })).toBeNull();
    expect(traceTotalsScope(wide)).not.toBeNull();
    expect(traceTotalsScope({ ...wide, durationComparisons: [{ op: 'gt', value: 1 }] })).toBeNull();
    expect(traceTotalsScope({ ...wide, spanCountComparisons: [{ op: 'gt', value: 1 }] })).toBeNull();
  });
});
