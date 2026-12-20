import { it, expect } from 'vitest';
import { matchesLogSearch } from './matcher.js';
import { addFieldClause } from './edit.js';
import { ok } from './test-helpers.js';
import type { MatchableLog } from './types.js';

const log = (metadata: Record<string, unknown>): MatchableLog => ({ message: 'm', level: 'info', service: 'api', metadata });
const m = (q: string, metadata: Record<string, unknown>) => matchesLogSearch(log(metadata), ok(q));

it.each([
  ['k:>3', 4, true],
  ['k:>3', 3, false],
  ['k:>=3', 3, true],
  ['k:<3', 2.5, true],
  ['k:<=3', 3, true],
  ['k:<=3', 3.1, false],
  ['k:>3', '4', true],
  ['k:>3', '4.5e0', true],
  ['k:<0', '-1', true],
  ['k:>3', ' 4', false],
  ['k:>3', '0x10', false],
  ['k:>3', 'abc', false],
  ['k:>3', true, false],
  ['k:>3', null, false],
  ['k:>3', [5], false],
  ['k:>3', { a: 5 }, false],
  ['k:>3', Infinity, false],
])('%s on %j is %s', (q, value, expected) => expect(m(q, { k: value })).toBe(expected));

it('never matches a missing key and ranges combine', () => {
  expect(m('k:<3', {})).toBe(false);
  expect(m('k:>=500 k:<600', { k: 503 })).toBe(true);
  expect(m('k:>=500 k:<600', { k: 600 })).toBe(false);
  expect(m('a.b:>1', { a: { b: 2 } })).toBe(true);
});

it('click-to-filter quotes a value that looks like a comparison', () => {
  expect(addFieldClause('', 'k', '>3', false)).toBe('k:">3"');
  expect(addFieldClause('k:>3', 'k', '5', false)).toBe('k:>3 k:5');
});
