import { describe, it, expect } from 'vitest';
import { parseLogQuery, type LogSearchQuery } from '@logtide/shared';
import { describeQuery, queryReading } from './query-describe';

function parse(input: string): LogSearchQuery {
  const res = parseLogQuery(input);
  if (res.ok === false) throw new Error(res.error.message);
  return res.query;
}

describe('describeQuery', () => {
  it('describes every clause kind', () =>
    expect(
      describeQuery(
        parse('timeout "conn refused" -debug a OR b level:(error OR critical) -service:api user.id:* -tmp:* path:*admin*'),
      ),
    ).toEqual([
      'Message contains the word "timeout"',
      'Message contains "conn refused"',
      'Message contains any of "a", "b"',
      'Message does not contain "debug"',
      'Level is one of error, critical',
      'Service is not api',
      'Metadata user.id exists',
      'Metadata tmp does not exist',
      'Metadata path contains admin',
    ]));

  it('describes equals, none-of and the remaining built-in labels', () =>
    expect(describeQuery(parse('host:web-1 -hostname:(a OR b) trace:t1 session:s1 span:sp1 env:prod'))).toEqual([
      'Host is web-1',
      'Host is none of a, b',
      'Trace is t1',
      'Session is s1',
      'Span is sp1',
      'Metadata env is prod',
    ]));

  it('returns nothing for an empty query', () => expect(describeQuery(parse(''))).toEqual([]));
});

describe('describeQuery comparisons', () => {
  it('describes every comparison', () =>
    expect(describeQuery(parse('a:>1 b:>=2 c:<3 d:<=4 level:error'))).toEqual([
      'Metadata a is greater than 1',
      'Metadata b is at least 2',
      'Metadata c is less than 3',
      'Metadata d is at most 4',
      'Level is error',
    ]));
});

describe('describeQuery with groups and regex', () => {
  it('writes each condition of the expression in the query language', () =>
    expect(describeQuery(parse('level:error (service:api) OR (service:db) ~i("fail")'))).toEqual([
      'Level is error',
      'Matches service:api OR service:db',
      'Matches ~i("fail")',
    ]));
});

describe('queryReading', () => {
  const reading = (input: string) => {
    const res = parseLogQuery(input);
    return res.ok ? queryReading(input, res.tokens, res.query) : null;
  };

  it('writes the implied parentheses when AND and OR mix', () => {
    expect(reading('a OR b c')).toBe('c AND (a OR b)');
    expect(reading('a OR b AND c')).toBe('c AND (a OR b)');
    expect(reading('(x) OR (y) level:error')).toBe('level:error AND (x OR y)');
    expect(reading('(a OR b c)')).toBe('(a OR b) AND c');
  });

  it.each(['', 'a b', 'a OR b', '(a) OR (b)', '(a b) OR (c d)', 'env:(a OR b) c', '~("a OR b") c'])(
    'says nothing for %j',
    (input) => expect(reading(input)).toBeNull(),
  );
});
