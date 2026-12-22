import { describe, expect, it } from 'vitest';
import { parseLogQuery } from '@logtide/shared';
import { toJs } from '@logtide/reservoir';
import { buildPatternSearch, type PatternSearchInput } from './search.js';
import { normalizeMessage } from './normalize.js';
import { Drain } from './drain.js';

const ENGINES = ['timescale', 'clickhouse', 'mongodb'] as const;

/** The first cluster of the messages, as the input of the search builder. */
function cluster(messages: string[], extra: Partial<PatternSearchInput> = {}): PatternSearchInput {
  const lines = messages.map(normalizeMessage);
  const drain = new Drain();
  lines.forEach((line, i) => drain.add('api', line, i));
  expect(drain.clusters).toHaveLength(1);
  const [{ words, seps }] = drain.clusters;
  return {
    service: 'api',
    words,
    seps,
    lines: lines.map((l) => l.line),
    complete: lines.every((l) => l.complete),
    findsOther: () => false,
    engine: 'timescale',
    ...extra,
  };
}

/** The regex the query language reads back from the query. */
function read(query: string) {
  const parsed = parseLogQuery(query);
  if (!parsed.ok) throw new Error(`${query}: ${parsed.error.message}`);
  const node = parsed.query.expression;
  return node?.kind === 'regex' ? node.regex : undefined;
}

const REALISTIC: [string, string[]][] = [
  ['nginx', [
    '10.0.0.1 - - [10/Oct/2026:13:55:36 +0000] "GET /api/users/42 HTTP/1.1" 200 2326 "-" "curl/8.0"',
    '10.0.0.9 - - [10/Oct/2026:13:55:37 +0000] "GET /api/users/7 HTTP/1.1" 404 12 "-" "curl/8.0"',
  ]],
  ['java', [
    'java.lang.NullPointerException: Cannot invoke "String.length()" because "name" is null\n\tat com.acme.A.b(A.java:12)',
    'java.lang.NullPointerException: Cannot invoke "String.length()" because "name" is null\n\tat com.acme.A.b(A.java:40)',
  ]],
  ['odoo', [
    '2026-12-01 10:00:00,123 1234 ERROR prod odoo.sql_db: bad query: SELECT * FROM res_partner WHERE id = 7',
    '2026-12-02 11:00:01,999 88 ERROR prod odoo.sql_db: bad query: SELECT * FROM res_partner WHERE id = 912',
  ]],
  ['json', [
    '{"event":"payment","orderId":"ord_8f3kd92xq","amount":12.5,"note":"a \\"quoted\\" word"}',
    '{"event":"payment","orderId":"ord_1a2b3c4d5","amount":3,"note":"a \\"quoted\\" word"}',
  ]],
  ['very long', [`start ${'x '.repeat(3000)}`, `start ${'x '.repeat(3000)}`]],
  ['other alphabets', ['Ошибка подключения к серверу 10.0.0.1 (попытка 3)', 'Ошибка подключения к серверу 10.0.0.2 (попытка 4)']],
  ['cjk and emoji', ['用户 123 登录失败 😀', '用户 9 登录失败 😀']],
  ['metacharacters', ['cost [$] a|b {x} (y) c++ \\d ^.*? done 1', 'cost [$] a|b {x} (y) c++ \\d ^.*? done 2']],
  ['tabs', ['id\t1\tstate\tok', 'id\t2\tstate\tok']],
];

describe('buildPatternSearch', () => {
  it.each(REALISTIC)('%s: a regex every engine accepts finds the examples', (_name, messages) => {
    for (const engine of ENGINES) {
      const input = cluster(messages, { engine });
      const search = buildPatternSearch(input);
      expect(search.approximate, engine).toBe(false);
      expect(search.query!.startsWith('service:api ~("')).toBe(true);
      const regex = read(search.query!.slice('service:api '.length))!;
      expect(regex.source).toBe(search.regex);
      expect(regex.source.length).toBeLessThanOrEqual(500);
      for (const message of messages) expect(new RegExp(toJs(regex)).test(message), `${engine} ${message}`).toBe(true);
    }
  });

  it('anchors both ends only when the examples are whole messages', () => {
    expect(buildPatternSearch(cluster(['job 1 done', 'job 2 done'])).regex).toBe('^job .* done$');
    expect(buildPatternSearch(cluster(['job 1 done\nmore', 'job 2 done\nmore'])).regex).toBe('^job .* done');
  });

  it('says it is approximate when the regex also finds another pattern', () => {
    const search = buildPatternSearch(cluster(['load 1 done', 'load 2 done'], { findsOther: (matcher) => matcher.test('load balancer all done') }));
    expect(search.approximate).toBe(true);
  });

  it('falls back to a text search when no regex can be written, and says so', () => {
    const messages = ['fixed text 1', 'fixed text 2'];
    const search = buildPatternSearch(cluster(messages), () => 'refused');
    expect(search).toMatchObject({ regex: '', approximate: true, query: 'service:api "fixed text "' });
    expect(parseLogQuery(search.query!).ok).toBe(true);
  });

  it('gives no query when there is nothing fixed to search', () => {
    expect(buildPatternSearch(cluster(['123', '456']))).toEqual({ regex: '', query: null, approximate: true });
  });

  it('quotes a service name the grammar would not read bare', () => {
    const search = buildPatternSearch(cluster(['job 1 done'], { service: 'my "svc"' }));
    expect(parseLogQuery(search.query!)).toMatchObject({
      ok: true,
      query: { fields: [{ field: { builtin: 'service' }, value: 'my "svc"' }] },
    });
  });
});
