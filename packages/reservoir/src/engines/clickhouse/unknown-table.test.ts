import { describe, expect, it } from 'vitest';
import { ClickHouseError } from '@clickhouse/client';
import { isUnknownTable } from './traces-table.js';

describe('isUnknownTable', () => {
  it.each([
    ['24.1', "Table logtide.traces_migration_lock does not exist. "],
    ['25.8', "Unknown table expression identifier 'traces_migration_lock' in scope SELECT 1 FROM traces_migration_lock. "],
    ['a later wording', 'No such thing. '],
  ])('knows the error of %s by its code', (_, message) => {
    expect(isUnknownTable(new ClickHouseError({ message, code: '60', type: 'UNKNOWN_TABLE' }))).toBe(true);
  });

  it('knows a wrapped message without a code', () => {
    expect(isUnknownTable(new Error("Unknown table expression identifier 'x' in scope"))).toBe(true);
    expect(isUnknownTable(new Error("Table x doesn't exist"))).toBe(true);
  });

  it('lets every other error through', () => {
    expect(isUnknownTable(new ClickHouseError({ message: 'Unknown expression identifier x', code: '47', type: 'UNKNOWN_IDENTIFIER' }))).toBe(false);
    expect(isUnknownTable(new Error('connect ECONNREFUSED'))).toBe(false);
    expect(isUnknownTable(undefined)).toBe(false);
  });
});
