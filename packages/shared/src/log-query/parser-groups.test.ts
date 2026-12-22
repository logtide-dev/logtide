import { describe, expect, it } from 'vitest';
import { addFieldClause, removeFieldClause } from './edit.js';
import { describeLogQuery } from './describe.js';
import { LOG_QUERY_MESSAGES as M } from './lexer.js';
import { logQueryRegexes, matchesLogSearch } from './matcher.js';
import { parseLogQuery } from './parser.js';
import { expectError, expectTokenCoverage, ok } from './test-helpers.js';
import type { LogQueryNode, MatchableLog, TextTerm } from './types.js';

const word = (value: string): LogQueryNode => ({ kind: 'text', term: { kind: 'word', value } as TextTerm });
const eq = (name: string, value: string): LogQueryNode => ({
  kind: 'field',
  clause: { field: name === 'level' || name === 'service' ? { builtin: name } : { metadata: name }, op: 'equals', value },
});
const empty = { all: [], anyOf: [], none: [] };

describe('groups', () => {
  it('parses the design examples', () => {
    expect(ok('(service:api level:error) OR (service:db "timeout")')).toEqual({
      text: empty,
      fields: [],
      expression: {
        kind: 'or',
        nodes: [
          { kind: 'and', nodes: [eq('service', 'api'), eq('level', 'error')] },
          { kind: 'and', nodes: [eq('service', 'db'), { kind: 'text', term: { kind: 'phrase', value: 'timeout' } }] },
        ],
      },
    });
    expect(ok('-(service:api path:/health)').expression).toEqual({
      kind: 'not',
      node: { kind: 'and', nodes: [eq('service', 'api'), eq('path', '/health')] },
    });
    expect(ok('(level:error) OR (service:db)').expression).toEqual({
      kind: 'or',
      nodes: [eq('level', 'error'), eq('service', 'db')],
    });
  });

  it('keeps the plain part of a mixed query flat', () => {
    const q = ok('timeout OR refused -db level:error (a OR env:x)'.replace('(a OR env:x)', '((a) OR (env:x))'));
    expect(q.text.anyOf).toHaveLength(1);
    expect(q.text.none).toHaveLength(1);
    expect(q.fields).toHaveLength(1);
    expect(q.expression).toEqual({ kind: 'or', nodes: [word('a'), eq('env', 'x')] });
  });

  it('binds OR tighter than AND, around groups too', () => {
    expect(ok('(a) OR (b) c')).toEqual({
      text: { all: [{ kind: 'word', value: 'c' }], anyOf: [], none: [] },
      fields: [],
      expression: { kind: 'or', nodes: [word('a'), word('b')] },
    });
  });

  it('joins values of one field inside a group', () => {
    expect(ok('(env:a OR env:b c)').expression).toEqual({
      kind: 'and',
      nodes: [{ kind: 'field', clause: { field: { metadata: 'env' }, op: 'in', values: ['a', 'b'] } }, word('c')],
    });
  });

  it('closes a group after a value without a space, and reads lists inside it', () => {
    expect(ok('(env:(a OR b))').expression).toEqual({
      kind: 'field',
      clause: { field: { metadata: 'env' }, op: 'in', values: ['a', 'b'] },
    });
    expect(ok('((x))').expression).toEqual(word('x'));
  });

  const or = (suggestion: string) => M.OR_MIXED(suggestion);
  it.each([
    ['level:error OR service:db', or('(level:error) OR (service:db)'), 12],
    ['(level:error OR service:db)', or('(level:error) OR (service:db)'), 13],
    ['(a) OR b', or('(a) OR (b)'), 4],
    ['(a b) OR c d', or('(a b) OR (c)'), 6],
    ['a OR b OR env:x (c)', or('(a) OR (b) OR (env:x)'), 7],
    ['-(a) OR (b)', M.OR_NEGATED, 5],
    ['(a) OR -(b)', M.OR_NEGATED, 4],
    ['(n:>1 OR n:2)', M.COMPARISON_OR, 6],
    ['()', M.EMPTY_GROUP, 0],
    ['a ("")', M.EMPTY_GROUP, 2],
    ['(a', M.UNCLOSED_PAREN, 0],
    ['(level:error OR ', M.UNCLOSED_PAREN, 0],
    ['level:error OR (', M.UNCLOSED_PAREN, 15],
    ['a)', M.STRAY_PAREN, 1],
    ['(a))', M.STRAY_PAREN, 3],
    ['a(b)', M.STRAY_PAREN, 1],
    ['(a)b', M.AFTER_GROUP, 3],
    ['"a"(b)', M.STRAY_PAREN, 3],
    ['(a OR)', M.OR_SIDES, 3],
    ['(AND a)', M.AND_SIDES, 1],
    ['(level:nope)', M.UNKNOWN_LEVEL('nope'), 1],
    ['-(a) -n:>1', M.COMPARISON_NEGATED('n', '<=', '1'), 5],
  ])('rejects %j', (q, message, position) => {
    expectError(q, message, position);
  });

  it('suggests a form that parses', () => {
    for (const q of ['level:error OR service:db', '(a b) OR c', 'a OR b OR env:x', 'k:"a b" OR level:warn']) {
      const r = parseLogQuery(q);
      expect(r.ok).toBe(false);
      if (r.ok) continue;
      const suggestion = r.error.message.split(': ').slice(1).join(': ');
      expect(parseLogQuery(suggestion).ok).toBe(true);
    }
  });

  it('limits conditions and nesting', () => {
    const terms = (n: number) => `(${Array.from({ length: n }, (_, i) => `w${i}`).join(' ')})`;
    expect(parseLogQuery(terms(50)).ok).toBe(true);
    expectError(terms(51), M.TOO_MANY_CONDITIONS, terms(51).indexOf('w50'));
    const nest = (n: number) => `${'('.repeat(n)}a${')'.repeat(n)}`;
    expect(parseLogQuery(nest(10)).ok).toBe(true);
    expectError(nest(11), M.TOO_DEEP, 10);
    // A query without groups keeps its old limits.
    expect(parseLogQuery(Array.from({ length: 60 }, (_, i) => `w${i}`).join(' ')).ok).toBe(true);
  });

  it('covers every character with a token', () => {
    for (const q of ['-(a OR b) c', '(env:(a OR b) path:~("^/x") ) -~i("y z")', '(a OR', 'a)', '~(x)']) {
      expectTokenCoverage(q, parseLogQuery(q).tokens);
    }
    expect(parseLogQuery('-(~("x"))').tokens.map((t) => t.kind)).toEqual(['negation', 'paren', 'regex', 'paren']);
  });
});

describe('regex in queries', () => {
  const regexes = (q: string) => logQueryRegexes(ok(q)).map((r) => [r.field, r.regex.source, r.regex.ignoreCase]);

  it('reads message and field regexes', () => {
    expect(regexes('path:~("^/api/v[0-9]+/")')).toEqual([[{ metadata: 'path' }, '^/api/v[0-9]+/', false]]);
    expect(regexes('~("user [0-9]+ failed")')).toEqual([['message', 'user [0-9]+ failed', false]]);
    expect(regexes('-~i("x") service:~( "a" )')).toEqual([
      ['message', 'x', true],
      [{ builtin: 'service' }, 'a', false],
    ]);
  });

  it('reads only \\" as an escape of the quotes', () => {
    expect(regexes('~("say \\"a\\.b\\" \\\\ \\d")')).toEqual([['message', 'say "a\\.b" \\\\ \\d', false]]);
  });

  it('joins regexes with OR like values of their field', () => {
    expect(ok('~("a") OR timeout').expression?.kind).toBe('or');
    expect(ok('k:~("a") OR k:b OR k:c').expression).toMatchObject({
      kind: 'or',
      nodes: [{ kind: 'field', clause: { op: 'in', values: ['b', 'c'] } }, { kind: 'regex' }],
    });
    expect(parseLogQuery('k:~("a") OR timeout').ok).toBe(false);
    expect(parseLogQuery('k:~("a") OR j:b').ok).toBe(false);
  });

  it.each(['~"abc"', '/abc/', '~abc', 'path:~abc', '~i"x"', '"~(x)"'])('still reads %j as before', (q) => {
    expect(ok(q).expression).toBeUndefined();
  });

  it('reports a bad regex where it is wrong', () => {
    expectError('x ~("a(?=b)")', 'Lookahead and lookbehind are not supported', 6);
    expectError('~("\\"(a)\\1")', 'Backreferences are not supported', 8);
    expectError('k:~("[z-a]")', 'Invalid range in class', 7);
    expectError('~(abc)', M.REGEX_QUOTES, 2);
    expectError('~("abc"', M.UNCLOSED_PAREN, 1);
    expectError('~("abc', M.UNCLOSED_QUOTE, 2);
    expectError('~("")', 'Empty regex', 3);
  });

  it('allows five regexes', () => {
    const q = (n: number) => Array.from({ length: n }, () => '~("a")').join(' ');
    expect(parseLogQuery(q(5)).ok).toBe(true);
    expectError(q(6), M.TOO_MANY_REGEXES, 35);
  });
});

describe('matching with groups and regex', () => {
  const log: MatchableLog = { message: 'db timeout', level: 'error', service: 'api', metadata: { n: 5, list: [1] } };

  it('never runs a regex itself and does not match without its results', () => {
    expect(matchesLogSearch(log, ok('~("db")'))).toBe(false);
    expect(matchesLogSearch(log, ok('-~("zzz")'))).toBe(false);
    expect(matchesLogSearch(log, ok('~("db")'), [true])).toBe(true);
    expect(matchesLogSearch(log, ok('-~("zzz")'), [false])).toBe(true);
  });

  it('reads results in order and ignores them for a field without text', () => {
    const q = ok('(~("a") missing:~("a*")) OR (n:~("5") -list:~("1"))');
    expect(matchesLogSearch(log, q, [true, true, true, true])).toBe(true);
    expect(matchesLogSearch(log, q, [true, true, false, true])).toBe(false);
  });

  it('gives a regex no text for numbers the engines write differently', () => {
    const q = ok('n:~(".")');
    const matches = (n: number) => matchesLogSearch({ ...log, metadata: { n } }, q, [true]);
    expect([0, 0.0001, -5, 1e14, 0.30000000000000004].map(matches)).toEqual([true, true, true, true, true]);
    expect([1e-7, 1e15, 1e21, -1e300].map(matches)).toEqual([false, false, false, false]);
  });

  it('negates a whole group, missing fields included', () => {
    expect(matchesLogSearch(log, ok('-(nope:x)'))).toBe(true);
    expect(matchesLogSearch(log, ok('-(nope:x OR level:error)'.replace('nope:x OR level:error', '(nope:x) OR (level:error)')))).toBe(false);
    expect(matchesLogSearch(log, ok('-(timeout n:5)'))).toBe(false);
    expect(matchesLogSearch(log, ok('-(timeout n:6)'))).toBe(true);
  });
});

describe('describeLogQuery', () => {
  it.each([
    ['timeout OR refused db', 'db AND (timeout OR refused)'],
    ['a OR b level:error', '(a OR b) AND level:error'],
    ['(service:api level:error) OR (service:db "timeout")', '(service:api AND level:error) OR (service:db AND "timeout")'],
    ['-(a) -(b c) -d', '-d AND -a AND -(b AND c)'],
    ['((a) OR (b)) OR ((c d))', '(a) OR (b) OR (c AND d)'],
    ['-path:~i("x \\"y\\"") k:(1 OR 2)', 'k:(1 OR 2) AND -path:~i("x \\"y\\"")'],
  ])('reads %j', (q, reading) => {
    expect(describeLogQuery(ok(q))).toBe(reading);
    expect(describeLogQuery(ok(reading))).toBeTruthy();
  });

  it('quotes the values a list would read as operators', () => {
    const reading = describeLogQuery(ok('k:(a OR "AND" OR "OR")'));
    expect(reading).toBe('k:(a OR "AND" OR "OR")');
    expect(ok(reading)).toEqual(ok('k:(a OR "AND" OR "OR")'));
  });

  it('is empty for an empty query', () => {
    expect(describeLogQuery(ok(''))).toBe('');
  });
});

describe('click to filter around groups', () => {
  it('leaves what is inside a group and narrows the whole query', () => {
    expect(addFieldClause('(level:error) OR (service:db)', 'level', 'warn', false)).toBe(
      '(level:error) OR (service:db) level:warn'
    );
    expect(addFieldClause('(env:a b) env:c', 'env', 'd', false)).toBe('(env:a b) env:d');
    expect(removeFieldClause('(env:a b) env:c', 'env')).toBe('(env:a b)');
    expect(addFieldClause('(a', 'env', 'd', false)).toBe('(a');
    expect(parseLogQuery(addFieldClause('a OR b', 'env', 'd', false)).ok).toBe(true);
  });
});
