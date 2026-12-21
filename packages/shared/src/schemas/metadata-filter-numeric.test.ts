import { describe, it, expect } from 'vitest';
import { metadataFilterSchema, parseDecimalNumber, NUMERIC_FILTER_OPS } from './metadata-filter.js';

describe('numeric metadata filters', () => {
  it.each(NUMERIC_FILTER_OPS)('%s takes a decimal number and never includes missing values', (op) => {
    expect(metadataFilterSchema.parse({ key: 'status', op, value: '-1.5' })).toMatchObject({ value: '-1.5', include_missing: false });
    for (const value of ['', 'abc', '0x10', ' 1', '1e999', undefined]) {
      expect(metadataFilterSchema.safeParse({ key: 'status', op, value }).success).toBe(false);
    }
    expect(metadataFilterSchema.safeParse({ key: 'status', op, value: '1', values: ['2'] }).success).toBe(false);
    expect(metadataFilterSchema.safeParse({ key: 'status', op, value: '1', include_missing: true }).success).toBe(false);
  });

  it('reads plain finite decimals only', () => {
    expect(parseDecimalNumber('500')).toBe(500);
    expect(parseDecimalNumber('1.5e3')).toBe(1500);
    for (const text of ['+1', '.5', '5.', '1 ', 'NaN', 'Infinity', '1,000']) expect(parseDecimalNumber(text)).toBeNull();
  });
});
