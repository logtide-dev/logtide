import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SigmaConditionEvaluator } from './condition-evaluator.js';
import { loadRules } from './rule-set.js';
import { toSql, type SqlOptions } from './to-sql.js';

/**
 * Every query, run on a real database, must find the events the engine finds.
 * SIGMA_TEST_POSTGRES=postgres://… SIGMA_TEST_CLICKHOUSE=http://user:pass@host:8123
 */
const POSTGRES = process.env.SIGMA_TEST_POSTGRES;
const CLICKHOUSE = process.env.SIGMA_TEST_CLICKHOUSE;

const texts = [
  '', ' ', 'a', 'A', 'ab', 'abc', 'ABC', 'a.c', 'a\nc', 'a\rc', 'a\u2028c', 'abc\n', '\nabc', 'foo bar', 'foo_bar', 'foo-bar', 'foo/bar', 'foo–bar',
  'foo—bar', 'foo―bar', 'C:\\Windows\\cmd.exe', 'c:\\windows\\CMD.EXE', 'C:\\\\x', '50%', '50x', '5_0', '5-0', 'a*b', 'a?b', 'a\\b', 'a\\*b',
  'é', 'É', 'aéb', 'null', 'true', 'TRUE', 'False', '0', '1', '443', '4430', '-1', '1.5', '1e3', 'x443', 'word word2', 'word', ' word ', 'éword', 'wordé',
  'CAFÉ', 'café x', 'Привет', 'ПРИВЕТ МИР', 'ẞ', 'x'.repeat(300), 'x'.repeat(299), 'x'.repeat(700),
  'a\u00a0b', 'a b', 'a\tb', '_', '%', '\\', '[x]', '{x}', 'x{2}', 'xx', 'xxx', '$HOME', '^a', 'a|b', '(a)', "it's", '"q"', 'x\u0001y', 'ſ', 'ß',
  '10.0.0.1', '10.255.1.2', '11.0.0.1', ' 10.0.0.1 ', '10.0.0.1%eth0', '10.0.0.1 %eth0', '010.000.0.01', '10.0.0.256', '10.0.0', '10.0.0.1.1',
  '192.168.1.1', '127.0.0.1', '::1', '::', ':::', '1::2::3', '::ffff:10.0.0.1', '::FFFF:10.0.0.1', '::ffff:a00:1', '::10.0.0.1', 'fe80::1', 'FE80::1%eth0',
  'fe80:0:0:0:0:0:0:1', 'fe80:0:0:0:0:0:0', 'fe80::0:0:0:0:0:1', '1:2:3:4:5:6:7::', '1:2:3:4:5:6:7:8', '1:2:3:4:5:6:7:8::', '1:2:3:4:5:6:1.2.3.4', '2001:db8::00001', 'fc00::1', 'fd12::',
  'powershell -enc SQBFAFgA', 'cG93ZXJzaGVsbA==', 'xxZm9vyy', 'ZM9V', 'cmd /c -x',
];
const numbers = [0, 1, -1, 5, 80, 443, 4430, 8080, 65535, 2147483647];
interface Row extends Record<string, unknown> { T?: string; U?: string; N?: number; F?: number; B?: boolean }
const rows: Row[] = [
  ...texts.map((T) => ({ T })),
  ...texts.map((T, i) => ({ T, U: texts[(i * 7 + 3) % texts.length], N: numbers[i % numbers.length], F: (i % 9) / 4, B: i % 2 === 0 })),
  ...numbers.map((N) => ({ N })),
  { B: true }, { B: false }, { F: 1.5 }, { F: 10 }, {},
];

const values = {
  '': ['a', 'ABC', "''", "' '", "'*'", "'?'", "'a?c'", "'*b*'", "'foo?bar'", "'a\\*b'", "'a\\\\*b'", "'50%'", "'5_0'", "'C:\\Windows\\*'", "'C:\\\\x'", 'null', 'true', '443', '1.5', '[a, abc, 443]', "['foo–bar', 'a?b', '_']", "'é'", "[É, abc]", "'привет*'", "'ß'"],
  '|contains': ["'fé'", "'c?FÉ'", "'ПРИ*ми'", "[ПРИВЕТ, foo]", 'a', "'%'", "'_'", "'\\'", "'a?b'", "'o*b'", "''", '443', "\"it's\"", "['x{', '|']"],
  '|contains|all': ['[a, b]', "['foo', 'b?r']"],
  '|startswith': ['A', "'c:\\win'", "'?b'", "'\\'"],
  '|endswith': ['C', "'.exe'", "'\\cmd.exe'", "'*'"],
  '|cased': ['a', 'ABC', "'A*'", "'É'", "'é'", 'True'],
  '|contains|cased': ['WINDOWS', 'Windows', "'É'"],
  '|windash|contains': ["'-bar'", "'foo-b?r'", "' /'", "'foo/bar'"],
  '|windash|endswith': ["'é-é'", "'-bar'"],
  '|windash': ["'foo-bar'"],
  '|base64|contains': ['powershell'],
  '|base64offset|contains': ['foo', "'IEX '"],
  '|utf16le|base64offset|contains': ['IEX'],
  '|cidr': ["[10.0.0.0/8, 192.168.0.0/16, 'fe80::/10']", '10.0.0.0/8', '10.0.0.1', '0.0.0.0/0', "'::/0'", "'::1/128'", 'fe80::/10', "'fc00::/7'", "'::ffff:10.0.0.0/104'", '10.128.0.0/9', "'::ffff:0:0/96'"],
  '|re': [
    "'abc'", "'^abc$'", "'^a.c$'", "'^a[^b]c$'", "'^$'", "'\\w+'", "'^\\w+$'", "'\\W'", "'^\\S+$'", "'\\s'", "'^[\\w ]+$'", "'^[^\\W_]+$'", "'\\d{3}'", "'^\\d+$'", "'\\D'",
    "'\\bword\\b'", "'\\Bword'", "'x{2}'", "'^x{2,}$'", "'x{2,3}?$'", "'\\{x\\}'", "'{x}'", "'[\\[\\]]'", "'[$^|]'", "'\\$HOME'", "'a|b'", "'^(?:a|ab)$'", "'(a|)b'", "'(?<n>a)b'", "'[a-c]{3}'",
    "'\\x01'", "'[\\x00-\\x1f]'", "'\\u00e9'", "'é'", "'\\\\'", "'[\\\\]cmd'", "'[%_-]'", "'[\\s\\S]c'", "'\\/'", "'(?i)abc'", "'(?i)[a-b]b'", "'(?i)[^a]b'", "'(?i)s'", "'(?i)\\W'", "'(?s)a.c'", "''", "'a*'", "'^(foo|c:).*(bar|exe)$'", "'^x{300}$'", "'x{300,}'", "'^x{280,299}$'", "'^x{300,}?$'",
  ],
  '|re|i': ["'cmd\\.exe$'", "'^[A-Z]+$'"],
  '|exists': ['true', 'false'],
};
const selections = Object.entries(values).flatMap(([mods, list]) => list.map((v) => `sel:\n  T${mods}: ${v}\ncondition: sel`));
const others = [
  ...['443', "'443'", "'0443'", '1.5', "'4*'", 'null', '[80, 443]', 'abc', '9007199254740993'].map((v) => `sel:\n  N: ${v}\ncondition: sel`),
  ...['gt', 'gte', 'lt', 'lte'].flatMap((op) => ['443', '1.25', "'0x50'"].flatMap((v) => ['N', 'F', 'B'].map((f) => `sel:\n  ${f}|${op}: ${v}\ncondition: sel`))),
  `sel:\n  N|contains: 43\ncondition: sel`, `sel:\n  N|re: '^4+'\ncondition: sel`, `sel:\n  N|exists: true\ncondition: not sel`,
  ...['1.5', "'1.50'", '1', 'abc', 'null'].map((v) => `sel:\n  F: ${v}\ncondition: sel`),
  ...['true', "'TRUE'", 'false', '1', "'t*'"].map((v) => `sel:\n  B: ${v}\ncondition: sel`),
  `words: [443, foo, 'a?c']\ncondition: words`, `words:\n  '|all': [a, b]\ncondition: words`, `words:\n  '|re': '^4\\d+$'\ncondition: words`, `words: ['true']\ncondition: words`,
  `sel:\n  T: abc\ncondition: not sel`, `sel:\n  T|re: b\ncondition: not sel`, `sel:\n  T|cidr: 10.0.0.0/8\ncondition: not sel`,
  `sel:\n  - T: abc\n  - N: 443\ncondition: sel`, `a:\n  T|contains: a\nb:\n  U|contains: b\nc:\n  N|gt: 100\ncondition: 2 of them`,
  `a1:\n  T|contains: a\na2:\n  U|contains: b\nx:\n  B: true\ncondition: 1 of a* and not x`, `a1:\n  T|contains: a\na2:\n  U|contains: b\ncondition: all of a* or not (a1 or a2)`,
  `a:\n  T: a\nb:\n  N: 1\ncondition: [a, b]`,
];
const detections = [...selections, ...others];

const wanted = (detection: string) => {
  const set = loadRules(`title: t\nlogsource: { product: test }\ndetection:\n${detection.replace(/^/gm, '  ')}\n`);
  if (!set.rules[0]) throw new Error(`${detection}: ${set.problems[0]?.message}`);
  const found = rows.flatMap((row, i) => (SigmaConditionEvaluator.evaluateDetection(set.rules[0].detection, { ...row }) ? [i] : []));
  return { rule: set.rules[0], found };
};
const options: Omit<SqlOptions, 'dialect'> = {
  table: 'sigma_to_sql_test',
  select: ['id'],
  columns: { T: 't', U: 'u', N: { column: 'n', type: 'integer' }, F: { column: 'f', type: 'number' }, B: { column: 'b', type: 'boolean' } },
  keywords: ['t', 'u', { column: 'n', type: 'integer' }, { column: 'b', type: 'boolean' }],
};

it('tries rules that find something and leave something out', () => {
  const useful = detections.filter((d) => {
    const { length } = wanted(d).found;
    return length > 0 && length < rows.length;
  });
  expect(useful.length).toBeGreaterThan(detections.length * 0.8);
});

it.each(['postgres', 'clickhouse'] as const)('keeps every value out of the text of the query: %s', (dialect) => {
  for (const detection of detections) {
    const { sql, params } = toSql(wanted(detection).rule, { ...options, dialect });
    const used = new Set(dialect === 'postgres' ? sql.match(/\$\d+/g) : sql.match(/\{p\d+:/g));
    expect(used.size, detection).toBe(Object.keys(params).length);
    // Only our own words and column names: no quotes a value could have come in with.
    expect(sql.replaceAll("'::ffff:'", '').replace(/'(?:g)?'/g, ''), detection).not.toContain("'");
  }
});

describe.skipIf(!POSTGRES)('on PostgreSQL', () => {
  const client = new pg.Client({ connectionString: POSTGRES });
  beforeAll(async () => {
    await client.connect();
    await client.query('CREATE TEMP TABLE sigma_to_sql_test (id int, t text, u text, n bigint, f double precision, b boolean)');
    const columns = [rows.map((_, i) => i), ...(['T', 'U', 'N', 'F', 'B'] as const).map((name) => rows.map((r) => r[name] ?? null))];
    await client.query(
      'INSERT INTO sigma_to_sql_test SELECT * FROM unnest($1::int[], $2::text[], $3::text[], $4::bigint[], $5::float8[], $6::boolean[])',
      columns
    );
  });
  afterAll(() => client.end());

  it.each(detections)('%s', async (detection) => {
    const { rule, found } = wanted(detection);
    const { sql, params } = toSql(rule, { ...options, dialect: 'postgres' });
    const result = await client.query(`${sql} ORDER BY id`, params as unknown[]);
    expect(result.rows.map((r) => [r.id, rows[r.id]])).toEqual(found.map((i) => [i, rows[i]]));
  });
});

describe.skipIf(!CLICKHOUSE)('on ClickHouse', () => {
  const run = async (query: string, params: Record<string, unknown> = {}, body?: string) => {
    const url = new URL(CLICKHOUSE!);
    const form = new FormData();
    form.set('query', query);
    const escape = (v: unknown) => String(v).replace(/[\\\t\n\r]/g, (c) => ({ '\\': '\\\\', '\t': '\\t', '\n': '\\n', '\r': '\\r' })[c]!);
    for (const [name, value] of Object.entries(params)) form.set(`param_${name}`, escape(value));
    const headers = { 'X-ClickHouse-User': url.username || 'default', 'X-ClickHouse-Key': decodeURIComponent(url.password) };
    const target = body === undefined ? url.origin : `${url.origin}/?query=${encodeURIComponent(query)}`;
    const response = await fetch(target, { method: 'POST', headers, body: body ?? form });
    const text = await response.text();
    if (!response.ok) throw new Error(text);
    return text;
  };
  beforeAll(async () => {
    await run('DROP TABLE IF EXISTS sigma_to_sql_test');
    await run('CREATE TABLE sigma_to_sql_test (id Int32, t Nullable(String), u Nullable(String), n Nullable(Int64), f Nullable(Float64), b Nullable(Bool)) ENGINE = Memory');
    const lines = rows.map((r, id) => JSON.stringify({ id, t: r.T ?? null, u: r.U ?? null, n: r.N ?? null, f: r.F ?? null, b: r.B ?? null }));
    await run('INSERT INTO sigma_to_sql_test FORMAT JSONEachRow', {}, lines.join('\n'));
  });
  afterAll(() => run('DROP TABLE IF EXISTS sigma_to_sql_test'));

  it.each(detections)('%s', async (detection) => {
    const { rule, found } = wanted(detection);
    const { sql, params } = toSql(rule, { ...options, dialect: 'clickhouse' });
    const ids = (await run(`${sql} ORDER BY id FORMAT TSV`, params as Record<string, unknown>)).split('\n').filter(Boolean).map(Number);
    expect(ids.map((i) => [i, rows[i]])).toEqual(found.map((i) => [i, rows[i]]));
  });
});
