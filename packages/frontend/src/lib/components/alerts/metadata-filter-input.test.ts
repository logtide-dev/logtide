import { describe, it, expect } from 'vitest';
import { metadataFilterValueError, NUMBER_FILTER_ERROR } from './metadata-filter-input';

describe('metadataFilterValueError', () => {
  it.each(['gt', 'gte', 'lt', 'lte'] as const)('accepts a plain number for %s', (op) => {
    expect(metadataFilterValueError({ op, value: '500' })).toBeNull();
    expect(metadataFilterValueError({ op, value: '-1.5e3' })).toBeNull();
  });

  it.each(['', ' 5', '5 ', 'abc', '0x10', '5ms', '1,5', '1e999'])('rejects %j', (value) => {
    expect(metadataFilterValueError({ op: 'gt', value })).toBe(NUMBER_FILTER_ERROR);
  });

  it('rejects a missing value and leaves other operators alone', () => {
    expect(metadataFilterValueError({ op: 'lt' })).toBe(NUMBER_FILTER_ERROR);
    expect(metadataFilterValueError({ op: 'equals', value: 'abc' })).toBeNull();
  });
});
