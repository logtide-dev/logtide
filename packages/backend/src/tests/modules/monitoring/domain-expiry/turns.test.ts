import { describe, it, expect } from 'vitest';
import { takeTurns } from '../../../../modules/monitoring/domain-expiry/turns.js';

const HOUR = 3600_000;
const row = (id: string, organization_id: string, checked: number | null, updated = 0) => ({
  id,
  organization_id,
  interval_seconds: 12 * 3600,
  last_checked_at: checked === null ? null : new Date(checked * HOUR),
  updated_at: new Date(updated * HOUR),
});
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

describe('takeTurns', () => {
  it('gives each organization a turn before any gets a second one', () => {
    const rows = [row('a1', 'a', 1), row('a2', 'a', 2), row('a3', 'a', 3), row('b1', 'b', 4), row('c1', 'c', 5)];
    expect(ids(takeTurns(rows, 4))).toEqual(['a1', 'b1', 'c1', 'a2']);
  });

  it('puts a new or edited monitor behind those already waiting', () => {
    const rows = [row('new', 'a', null, 100), row('old', 'b', 1), row('edited', 'c', null, 101)];
    expect(ids(takeTurns(rows, 3))).toEqual(['old', 'new', 'edited']);
  });
});
