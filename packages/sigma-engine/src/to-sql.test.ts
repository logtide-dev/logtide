import { describe, expect, it } from 'vitest';
import { loadRules } from './rule-set.js';
import { SqlConversionError, toSql, type SqlOptions } from './to-sql.js';

const rule = (detection: string) =>
  loadRules(`title: t\nlogsource: { product: test }\ndetection:\n${detection.replace(/^/gm, '  ')}\n`).rules[0];
const columns: SqlOptions['columns'] = {
  Image: 'image',
  User: 'user',
  Port: { column: 'dst_port', type: 'integer' },
  Score: { column: 'score', type: 'number' },
  Deep: { sql: "data->>'deep'" },
};
const pg = (detection: string, more: Partial<SqlOptions> = {}) =>
  toSql(rule(detection), { dialect: 'postgres', table: 'logs.events', columns, ...more });
const ch = (detection: string, more: Partial<SqlOptions> = {}) =>
  toSql(rule(detection), { dialect: 'clickhouse', table: 'events', columns, ...more });
const problems = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    if (error instanceof SqlConversionError) return error.problems.map((p) => [p.code, p.path]);
    throw error;
  }
  return [];
};

describe('toSql', () => {
  it('writes a PostgreSQL query with every value as a parameter', () => {
    const { sql, where, params } = pg(`sel:\n  Image|endswith: '\\cmd.exe'\n  User: Bob\ncondition: sel`);
    expect(sql).toBe(`SELECT * FROM "logs"."events" WHERE ${where}`);
    expect(params).toEqual(['%\\\\cmd.exe', 'bob']);
    expect(where).toContain('$1::text');
    expect(where).not.toContain('cmd.exe');
  });

  it('writes a ClickHouse query with named parameters', () => {
    const { sql, params } = ch(`sel:\n  Image|contains: 50%_a\ncondition: sel`);
    expect(sql).toMatch(/^SELECT \* FROM `events` WHERE .*\{p1:String\}/);
    expect(params).toEqual({ p1: '%50\\%\\_a%' });
  });

  it('keeps the names and values of a hostile rule out of the text', () => {
    const { where } = pg(`sel:\n  Image: "x' OR 1=1 --"\ncondition: sel`, { columns: { Image: 'im"age' } });
    expect(where).toContain('"im""age"');
    expect(where).not.toContain('1=1');
  });

  it('compares numbers as numbers', () => {
    const { where, params } = pg(`sel:\n  Port: 443\n  Score|gte: 7.5\ncondition: sel`);
    expect(where).toContain('"dst_port" = $1::bigint');
    expect(where).toContain('"score" >= $2::double precision');
    expect(params).toEqual([443, 7.5]);
  });

  it('names every field without a column at once', () => {
    expect(problems(() => pg(`sel:\n  A: 1\n  B: 2\n  Image: x\ncondition: sel`))).toEqual([
      ['unknown_column', 'detection.sel.A'],
      ['unknown_column', 'detection.sel.B'],
    ]);
  });

  it('does not take inherited names for columns', () => {
    expect(problems(() => pg(`sel:\n  toString: 1\ncondition: sel`))).toEqual([['unknown_column', 'detection.sel.toString']]);
  });

  it('ignores selections the condition does not use', () => {
    expect(problems(() => pg(`sel:\n  Image: x\nother:\n  Nope: 1\ncondition: sel`))).toEqual([]);
  });

  it('needs to be told where keywords are searched', () => {
    const keywords = `words: [mimikatz]\ncondition: words`;
    expect(problems(() => pg(keywords))).toEqual([['keywords', 'detection.words']]);
    expect(pg(keywords, { keywords: ['message'] }).params).toEqual(['%mimikatz%']);
  });

  it.each([
    ['the Greek sigma, whose small form depends on its place', `Image: 'ΟΔΟΣ'`, 'not_ascii'],
    ['ordering on a text column', `Image|gt: 5`, 'needs_number'],
    ['text search on a fractional number', `Score|contains: 5`, 'needs_text'],
    ['a look-ahead', `Image|re: 'a(?=b)'`, 'regex'],
    ['a back-reference', `Image|re: '(a)\\1'`, 'regex'],
    ['line anchors', `Image|re|m: '^a'`, 'regex'],
    ['a zero byte', `Image: "a\\0"`, 'zero_byte'],
  ])('refuses %s', (_, field, code) => {
    for (const convert of [pg, ch]) {
      expect(problems(() => convert(`sel:\n  ${field}\ncondition: sel`)).map(([c]) => c)).toEqual([code]);
    }
  });

  it('refuses what the engine refuses', () => {
    const broken = { ...rule(`sel:\n  Image: x\ncondition: sel`), detection: { sel: { Image: 'x' }, condition: 'sel | count() > 5' } };
    expect(problems(() => toSql(broken, { dialect: 'postgres', table: 't', columns }))).toEqual([['aggregation', 'detection.condition']]);
  });

  it('looks for a list of plain values at once', () => {
    const { where, params } = pg(`sel:\n  Image: [A, b, a]\ncondition: sel`);
    expect(where).toBe('("image" IS NOT NULL AND lower("image" COLLATE "C") IN ($1::text, $2::text))');
    expect(params).toEqual(['a', 'b']);
  });

  it('reads an address once for a list of ranges', () => {
    const one = pg(`sel:\n  Image|cidr: 10.0.0.0/8\ncondition: sel`).where.length;
    const three = pg(`sel:\n  Image|cidr: [10.0.0.0/8, 172.16.0.0/12, 'fe80::/10']\ncondition: sel`).where.length;
    expect(three).toBeLessThan(one * 2);
  });
});
