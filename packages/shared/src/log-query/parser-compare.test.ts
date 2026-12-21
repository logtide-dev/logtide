import { it, expect, describe } from 'vitest';
import { parseLogQuery } from './parser.js';
import { ok, expectError, expectTokenCoverage } from './test-helpers.js';

const md = (k: string) => ({ metadata: k });

it.each([
  ['spans:>3', 'gt', '3'],
  ['spans:>=3', 'gte', '3'],
  ['spans:<3', 'lt', '3'],
  ['spans:<=3', 'lte', '3'],
  ['x:>-1.5', 'gt', '-1.5'],
  ['x:>=1e3', 'gte', '1e3'],
  ['http.response.status_code:>=500', 'gte', '500'],
])('parses %j', (q, op, value) => {
  expect(ok(q).fields).toEqual([{ field: md(q.split(':')[0]), op, value }]);
});

it('two clauses on one key make a range', () => {
  expect(ok('status:>=500 status:<600').fields).toEqual([
    { field: md('status'), op: 'gte', value: '500' },
    { field: md('status'), op: 'lt', value: '600' },
  ]);
});

it('a quoted operator stays text equality', () => {
  expect(ok('k:">3"').fields).toEqual([{ field: md('k'), op: 'equals', value: '>3' }]);
  expect(ok('k:(">3" OR "<4")').fields).toEqual([{ field: md('k'), op: 'in', values: ['>3', '<4'] }]);
});

it('free text with an operator is not a clause', () => {
  expect(ok('spans > 3').text.all).toHaveLength(3);
  expect(ok('spans > 3').fields).toEqual([]);
});

describe('errors', () => {
  it('reports an invalid number at the operand', () => {
    expectError('spans:>', 'Expected a number after >, like key:>500', 7);
    expectError('a spans:>=abc', 'Expected a number after >=, like key:>=500', 10);
    expectError('spans:<1,5', 'Expected a number after <, like key:<500', 7);
    expectError('spans:<=0x10', 'Expected a number after <=, like key:<=500', 8);
    expectError('spans:>1e999', 'Expected a number after >, like key:>500', 7);
    expectError('spans:> 3', 'Expected a number after >, like key:>500', 7);
  });

  it('refuses a negated comparison and suggests the opposite', () => {
    expectError('-spans:>3', 'A comparison cannot be negated, use spans:<=3 instead', 0);
    expectError('x -spans:>=3', 'A comparison cannot be negated, use spans:<3 instead', 2);
    expectError('-spans:<3', 'A comparison cannot be negated, use spans:>=3 instead', 0);
    expectError('-spans:<=3', 'A comparison cannot be negated, use spans:>3 instead', 0);
  });

  it('refuses comparisons in lists and OR chains', () => {
    expectError('k:(>3 OR 5)', 'Comparisons cannot be used in lists, use one clause per bound, like key:>=1 key:<5', 3);
    expectError('k:(5 OR <3)', 'Comparisons cannot be used in lists, use one clause per bound, like key:>=1 key:<5', 8);
    expectError('k:>3 OR k:>5', 'Comparisons cannot be joined with OR, use one clause per bound, like key:>=1 key:<5', 5);
    expectError('k:5 OR k:>5', 'Comparisons cannot be joined with OR, use one clause per bound, like key:>=1 key:<5', 4);
  });

  it('uses the built-in error for built-in fields', () => {
    expectError('level:>3', 'The level field supports only level:value, -level:value and level:(a OR b)', 0);
    expectError('service:<=3', 'The service field supports only service:value, -service:value and service:(a OR b)', 0);
    expectError('trace:>3', 'The trace field supports only trace:value', 0);
    expectError('host:>=1', 'The host field supports only host:value, -host:value and host:(a OR b)', 0);
  });

  it('marks the clause as an error token', () => {
    const r = parseLogQuery('a spans:>x b');
    expect(r.tokens.map((t) => t.kind)).toEqual(['word', 'error', 'word']);
    for (const q of ['a spans:>x b', '-k:>1', 'k:(>1) x', 'k:>1 OR k:<2']) expectTokenCoverage(q, parseLogQuery(q).tokens);
  });
});

describe('units', () => {
  it('are refused unless the key is allowed', () => {
    expectError('duration:>500ms', 'Units like "ms" are not supported for duration: the unit of a stored value is unknown, use a plain number', 13);
    expectError('x:>5s', 'Units like "s" are not supported for x: the unit of a stored value is unknown, use a plain number', 4);
    expectError('x:>1.5abc', 'Units like "abc" are not supported for x: the unit of a stored value is unknown, use a plain number', 6);
  });

  it('are kept as typed for allowed keys', () => {
    const r = parseLogQuery('duration:>500ms duration:<=2s spans:>3 d:>1', { durationKeys: ['duration'] });
    expect(r.ok && r.query.fields).toEqual([
      { field: md('duration'), op: 'gt', value: '500ms' },
      { field: md('duration'), op: 'lte', value: '2s' },
      { field: md('spans'), op: 'gt', value: '3' },
      { field: md('d'), op: 'gt', value: '1' },
    ]);
    for (const u of ['ns', 'us', 'ms', 's', 'm', 'h']) expect(parseLogQuery(`duration:>1${u}`, { durationKeys: ['duration'] }).ok).toBe(true);
  });

  it('allowed keys still reject unknown units and other keys keep refusing', () => {
    const o = { durationKeys: ['duration'] };
    const msg = (q: string) => {
      const r = parseLogQuery(q, o);
      return r.ok ? null : r.error;
    };
    expect(msg('duration:>5xs')).toEqual({ message: 'Unknown unit "xs" (use ns, us, ms, s, m or h)', position: 11 });
    expect(msg('duration:>5MS')).toEqual({ message: 'Unknown unit "MS" (use ns, us, ms, s, m or h)', position: 11 });
    expect(msg('duration:>1e999h')?.message).toBe('Expected a number after >, like key:>500');
    expect(msg('spans:>5ms')?.position).toBe(8);
  });
});
