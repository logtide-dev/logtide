// Groups, OR across fields and regex: the three engines and the in-memory
// matcher must return the same logs. The engine differences that are allowed
// are explicit: a case lists the engines that refuse its regex, and no random
// query uses a word TimescaleDB would stem into another.

import { describe, expect, it } from 'vitest';
import {
  logQueryRegexes,
  matchesLogSearch,
  parseLogQuery,
  parseLogRegex,
  regexSubject,
  type MatchableLog,
} from '@logtide/shared';
import type { ConformanceContext, ConformanceEngine } from '../harness.js';
import { QueryTimeoutError, RegexNotSupportedError } from '../../core/errors.js';
import { compileLogSearch, mergeCompiledSearch } from '../../core/log-search.js';
import { engineRegexProblem, toJs } from '../../core/regex-dialect.js';
import { openConformanceReservoir } from '../targets.js';
import type { IReservoir } from '../../core/reservoir-interface.js';
import type { CountParams, LogRecord, QueryParams } from '../../core/types.js';

const PROJECT = '00000000-0000-4000-8000-00000000fe01';
const RANDOM_PROJECT = '00000000-0000-4000-8000-00000000fe02';
const BASE = Date.UTC(2026, 0, 6, 10);
const range = { from: new Date(BASE - 60_000), to: new Date(BASE + 3_600_000) };

type Row = Partial<LogRecord> & { message: string; hostname?: string };

const ROWS: Row[] = [
  { message: 'user 42 failed', level: 'error', hostname: 'web-1', metadata: { path: '/api/v1/users', code: 500, ok: true, tags: ['a', 'b'], obj: { k: 'v' } } },
  { message: 'user abc failed', hostname: 'web-2', metadata: { path: '/api/v2/orders', code: 200 } },
  { message: 'User 7 FAILED', service: 'Worker-1' },
  { message: 'line one\nline two', metadata: { path: 'a\nb' } },
  { message: 'trailing newline\n' },
  { message: 'préfixe ÉCHEC été 東京 😀' },
  { message: 'GET /health 200 12ms', traceId: '0123456789abcdef0123456789abcdef', spanId: 'fedcba9876543210', sessionId: 'sess-9' },
  { message: 'x' },
  { message: 'tab\there \\ slash (paren) [br] {brace} a.b*c+d?e^f$g|h-i' },
  { message: 'foobar foo_bar foo-bar foo bar' },
  { message: 'greek Σ σ ς kelvin K k' },
  { message: 'empty path', metadata: { path: '' } },
  { message: 'db timeout', level: 'warn', service: 'db', metadata: { code: '500', ok: 'yes' } },
  { message: 'null code', metadata: { code: null, path: { a: 1 } } },
];

const record = (row: Row, i: number, projectId: string): LogRecord => ({
  time: new Date(BASE + i * 1000),
  projectId,
  service: row.service ?? 'api',
  level: row.level ?? 'info',
  message: row.message,
  metadata: { ...row.metadata, ...(row.hostname ? { hostname: row.hostname } : {}) },
  ...(row.traceId ? { traceId: row.traceId } : {}),
  ...(row.spanId ? { spanId: row.spanId } : {}),
  ...(row.sessionId ? { sessionId: row.sessionId } : {}),
});

const RECORDS = ROWS.map((row, i) => record(row, i, PROJECT));
const all = ROWS.map((_, i) => i + 1);
const except = (...ids: number[]): number[] => all.filter((i) => !ids.includes(i));

interface Case {
  q: string;
  /** 1-based positions in ROWS. */
  expected: number[];
  refusedOn?: ConformanceEngine[];
}

const CASES: Case[] = [
  // Literals, anchors, classes, shorthands.
  { q: '~("user")', expected: [1, 2] },
  { q: '~("user [0-9]+ failed")', expected: [1] },
  { q: '~i("user [0-9]+ failed")', expected: [1, 3] },
  { q: '~("^user")', expected: [1, 2] },
  { q: '~("failed$")', expected: [1, 2] },
  { q: '~("^x$")', expected: [8] },
  { q: '~("user (42|abc) ")', expected: [1, 2] },
  { q: '~("^(?:GET|POST) /")', expected: [7] },
  { q: '~("[[\\]{}]br")', expected: [9] },
  { q: '~("a\\.b\\*c\\+d\\?e\\^f\\$g\\|h\\-i")', expected: [9] },
  { q: '~("\\\\ slash \\(paren\\)")', expected: [9] },
  { q: '~("tab\\there")', expected: [9] },
  { q: '~("\\d\\dms")', expected: [7] },
  { q: '~("user\\s\\d")', expected: [1] },
  { q: '~("^\\w+ \\w+$")', expected: [13, 14, 12].sort((a, b) => a - b) },
  { q: '~("\\bfoo\\b")', expected: [10] },
  { q: '~("\\bbar\\b")', expected: [10] },
  { q: '~("[^a-z ]{3}")', expected: [3, 6, 7] },
  { q: '~("o{2}b")', expected: [10] },
  { q: '~("fo{1,3}bar")', expected: [10] },
  { q: '~("colou?r|timeout")', expected: [13] },
  // Newlines: `.` never takes one, `^` and `$` are the ends of the value.
  { q: '~("one.line")', expected: [] },
  { q: '~("one\\nline")', expected: [4] },
  { q: '~("one[^x]line")', expected: [4] },
  { q: '~("^line two")', expected: [] },
  { q: '~("line one$")', expected: [] },
  { q: '~("newline$")', expected: [] },
  { q: '~("newline\\n$")', expected: [5] },
  // Unicode and case.
  { q: '~("échec")', expected: [] },
  { q: '~i("échec")', expected: [6] },
  { q: '~("東京 .$")', expected: [6] },
  { q: '~("[😀-😂]")', expected: [6] },
  { q: '~("\\w+fixe")', expected: [] },
  { q: '~i("σ σ")', expected: [11] },
  { q: '~("K k")', expected: [11] },
  { q: '~i("KELVIN k K")', expected: [11] },
  // Matching the empty string still needs a value.
  { q: '~("z*")', expected: all },
  { q: 'path:~("a*")', expected: [1, 2, 4, 12] },
  { q: '-path:~("a*")', expected: except(1, 2, 4, 12) },
  { q: 'path:~("^$")', expected: [12] },
  // The text of numbers and booleans; lists, objects and null have none.
  { q: 'code:~("^5")', expected: [1, 13] },
  { q: 'code:~("00$")', expected: [1, 2, 13] },
  { q: 'ok:~("true|yes")', expected: [1, 13] },
  { q: 'tags:~("a")', expected: [] },
  { q: 'obj:~("v")', expected: [] },
  { q: 'obj.k:~("^v$")', expected: [1] },
  { q: 'path:~("^/api/v[0-9]+/")', expected: [1, 2] },
  { q: 'path:~("a.b")', expected: [] },
  { q: 'host:~("^web-")', expected: [1, 2] },
  { q: 'service:~i("^worker-\\d$")', expected: [3] },
  { q: 'level:~("^(warn|error)$")', expected: [1, 13] },
  { q: 'trace:~("abcdef$")', expected: [7] },
  { q: 'span:~("^fed")', expected: [7] },
  { q: 'session:~("sess-\\d")', expected: [7] },
  { q: '-session:~(".*")', expected: except(7) },
  // Groups and OR across fields.
  { q: '(level:error) OR (service:db)', expected: [1, 13] },
  { q: '(service:api level:error) OR (service:db "timeout")', expected: [1, 13] },
  { q: '-(level:error) -(service:db)', expected: except(1, 13) },
  { q: '-(code:500 path:~("users"))', expected: except(1) },
  { q: '-(code:500)', expected: except(1, 13) },
  { q: '-(code:>=500)', expected: except(1, 13) },
  { q: '-(path:*)', expected: except(1, 2, 4, 12, 14) },
  { q: '-(path:*users*)', expected: except(1) },
  { q: '-(-code:500)', expected: [1, 13] },
  { q: '-(host:web-1)', expected: except(1) },
  { q: '-(host:(web-1 OR web-2))', expected: except(1, 2) },
  { q: '-(trace:0123456789abcdef0123456789abcdef)', expected: except(7) },
  { q: '-(session:sess-9)', expected: except(7) },
  { q: '-((level:error) OR (code:200))', expected: except(1, 2) },
  { q: '((timeout) OR (failed)) -(level:warn)', expected: [1, 2, 3] },
  { q: '(a OR x) OR (timeout)', expected: [8, 9, 13] },
  { q: '-(user failed) level:info', expected: except(1, 2, 3, 13) },
  { q: '~("^user") OR x', expected: [1, 2, 8] },
  { q: '-~("a")', expected: [3, 4, 6, 8, 11, 13, 14] },
  { q: '("   ")', expected: [] },
  // Open repeats that a backtracking engine must rewrite or refuse.
  { q: '~("user.*failed")', expected: [1, 2] },
  { q: '~("^GET .*ms$")', expected: [7] },
  { q: '~("one.*two")', expected: [] },
  { q: '~("line.+two")', expected: [4] },
  { q: '~("^line.*two$")', expected: [] },
  { q: '~("foo.*foo.*bar$")', expected: [10] },
  { q: '~("a+$")', expected: [] },
  { q: '~("(o+)+b")', expected: [10] },
  { q: '~("e[a-z]*y")', expected: [12], refusedOn: ['mongodb'] },
  { q: '~("x(o+)+b")', expected: [], refusedOn: ['mongodb'] },
  { q: '~("o[^z]*o[^z]*z")', expected: [], refusedOn: ['mongodb'] },
  { q: '~("[ab]{200}[cd]{100}")', expected: [] },
  { q: '~("q[^z]{0,100}qz")', expected: [] },
  // Anchored: one start position, so a small automaton and RE2 takes it.
  { q: '~("^q[^z]{0,100}qz")', expected: [] },
  // Anchored and still exploding, and Hyperscan takes no anchor.
  { q: '~("^.*q[^z]{0,100}qz")', expected: [], refusedOn: ['clickhouse'] },
];

// ----------------------------------------------------------------------------
// Pathological patterns on long values
// ----------------------------------------------------------------------------

const LONG_PROJECT = '00000000-0000-4000-8000-00000000fe03';
const MANY_PROJECT = '00000000-0000-4000-8000-00000000fe04';
const LIMIT_MS = 2_000;
/** What a read may take past the limit: the value or block it is on. */
const SLACK_MS = 4_000;

/** Seeded noise of two letters: what makes an automaton need every state. */
function noise(length: number, seed: number, alphabet = 'ab'): string {
  const chars = new Array<string>(length);
  for (let i = 0; i < length; i++) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    chars[i] = alphabet[(seed >> 16) % alphabet.length];
  }
  return chars.join('');
}

/** Against one value of 1 MB of each shape. */
const PATHOLOGICAL = [
  '(a+)+$', 'x(a+)+$', '^(a|a)*b', '(a|aa)+c', 'a*a*a*a*b', 'a+$', '[a-z]*[a-z]*[a-z]*[0-9]', 'a.*a.*a.*b',
  '(?:a{255}){3}c', 'a[ab]{255}c', '[ab]*a[ab]{200}c', '(?:a|b)*a(?:a|b){250}[ab]{250}[ab]{250}c',
  'a.{0,255}c', '!.{0,200}c', '\\b(a|b)+\\b!',
  'a.{0,9}c', 'a.{0,100}c', '(?:a|b){250}[ab]{250}c', '(?:[ab]{250}){4}c',
  'x.{0,99}[^q]{199}y', 'x.{0,49}[^q]{49}y', 'timeout.{0,100}retry', 'error.{0,50}timeout',
  '(?:a?b?c?d?){249}z', '(?:a?b?c?d?){70}z', '(?:a?){255}(?:a?){255}z',
  // Anchored counted repeats, and what Hyperscan takes longest to compile.
  '^a.{0,255}c', '^x.{0,100}y', '^[ab]{0,255}a[ab]{0,200}c', 'a.{0,255}b.{0,255}c', '(?:a.{0,200}){4}c',
];

/** Against many long values, a pattern each engine accepts and needs longest for. */
const SLOW: Record<string, string> = {
  timescale: '(?:a|b)*a(?:a|b){250}[ab]{250}c',
  clickhouse: '[ab]*a.*a.*bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbc',
  mongodb: 'a.{0,100}c',
};

function describeRegexLimits(engine: 'timescale' | 'clickhouse' | 'mongodb', seedInto: () => ConformanceContext): void {
  describe('pathological regex', () => {
    let limited: Awaited<ReturnType<typeof openConformanceReservoir>> | undefined;
    const open = async () => {
      if (limited) return limited;
      seedInto().subject();
      limited = await openConformanceReservoir(engine, { analyticsTimeoutMs: LIMIT_MS });
      // Each ends with the last letters of the patterns, out of their reach: an engine that
      // looks for them first cannot answer without trying.
      const tail = `${'\n'.repeat(400)}c y retry timeout`;
      const big = [
        noise(1_000_000, 1),
        `${'a'.repeat(1_000_000)}!`,
        'x'.repeat(1_000_000),
        'timeout '.repeat(125_000),
      ].map((value) => `${value}${tail}`);
      const long = [
        ...big.map((message, i) => record({ message }, i, LONG_PROJECT)),
        // Enough bytes that the slow patterns cannot finish inside the limit.
        // The `c` far from every `a`: the engine cannot tell from a missing letter that nothing matches.
        ...Array.from({ length: 300 }, (_, i) =>
          record({ message: `${noise(100_000, i + 3)}${'b'.repeat(600)}c` }, i, MANY_PROJECT),
        ),
      ];
      for (let i = 0; i < long.length; i += 50) expect((await limited.ingest(long.slice(i, i + 50))).failed).toBe(0);
      return limited;
    };

    const timed = async (projectId: string, source: string): Promise<{ outcome: string; ms: number }> => {
      const reservoir = await open();
      const parsed = parseLogQuery(`~("${source}")`);
      if (!parsed.ok) throw new Error(parsed.error.message);
      const params = mergeCompiledSearch({ projectId, ...range }, compileLogSearch(parsed.query)) as QueryParams;
      const start = performance.now();
      let outcome: string;
      try {
        outcome = `${(await reservoir.count(params as CountParams)).count} rows`;
      } catch (err) {
        if (err instanceof QueryTimeoutError) outcome = 'timeout';
        else if (err instanceof RegexNotSupportedError) outcome = 'refused';
        else throw err;
      }
      const ms = Math.round(performance.now() - start);
      console.log(`[regex-time] ${engine} ${projectId === LONG_PROJECT ? '1MB' : '300x100kB'} ${source} : ${outcome} ${ms} ms`);
      return { outcome, ms };
    };

    it.each(PATHOLOGICAL)('%s is refused or ends within the limit on 1 MB values', { timeout: 120_000 }, async (source) => {
      const { outcome, ms } = await timed(LONG_PROJECT, source);
      if (outcome !== 'refused') expect(ms).toBeLessThan(LIMIT_MS + SLACK_MS);
    });

    if (engine === 'clickhouse') {
      // Hyperscan is not interrupted inside a block either: it has to be fast on many long values.
      it.each(['a[ab]{255}c', 'a.{0,255}c', '^a.{0,255}c'])('%s ends within the limit on many long values', { timeout: 120_000 }, async (source) => {
        const { outcome, ms } = await timed(MANY_PROJECT, source);
        expect(outcome).not.toBe('refused');
        expect(ms).toBeLessThan(LIMIT_MS + SLACK_MS);
      });
    }

    it('a slow read is stopped at the limit while others go on', { timeout: 120_000 }, async () => {
      const reservoir = await open();
      const slow = timed(MANY_PROJECT, SLOW[engine]);
      const other = await reservoir.count({ projectId: LONG_PROJECT, ...range } as CountParams);
      expect(other.count).toBe(4);
      const { outcome, ms } = await slow;
      // What ClickHouse accepts runs at scanning speed: it may well finish first.
      if (engine !== 'clickhouse') expect(outcome).toBe('timeout');
      expect(ms).toBeLessThan(LIMIT_MS + SLACK_MS);
      await limited!.close();
    });
  });
}

// ----------------------------------------------------------------------------
// Values the engines once read differently
// ----------------------------------------------------------------------------

const EDGE_PROJECT = '00000000-0000-4000-8000-00000000fe05';

const EDGE_ROWS: Row[] = [
  { message: 'caf' },
  { message: 'café' },
  { message: 'a東b', metadata: { num: 1e-7 } },
  { message: 'a', metadata: { num: 1e21 } },
  { message: 'numeric host', metadata: { hostname: 5, num: 0.30000000000000004 } },
  { message: 'host list', metadata: { hostname: ['web-1'], num: 100000000000000 } },
  { message: 'empty host', hostname: 'web-1', metadata: { num: 5000000000 } },
  { message: 'small', metadata: { num: 0.0001 } },
  { message: 'negative', metadata: { num: -12.5 } },
  { message: 'zero', metadata: { num: 0 } },
];
const EDGE_RECORDS = EDGE_ROWS.map((row, i) => record(row, i, EDGE_PROJECT));
const edgeAll = EDGE_ROWS.map((_, i) => i + 1);
const edgeExcept = (...ids: number[]): number[] => edgeAll.filter((i) => !ids.includes(i));

const EDGE_CASES: Case[] = [
  // A repeat of a character outside ASCII.
  { q: '~("café?")', expected: [1, 2] },
  { q: '~("^café*$")', expected: [1, 2] },
  { q: '-~("café?")', expected: edgeExcept(1, 2) },
  { q: '~("a東?")', expected: [1, 2, 3, 4, 8, 9] },
  { q: '~i("CAF😀{0,2}")', expected: [1, 2] },
  { q: '~("^caf(é){0,2}$")', expected: [1, 2] },
  // A hostname is a string.
  { q: '-(host:5)', expected: edgeAll },
  { q: '(host:5) OR (zero)', expected: [10] },
  { q: '-(host:web-1)', expected: edgeExcept(7) },
  { q: '-(host:"")', expected: edgeAll },
  { q: 'host:~(".")', expected: [7] },
  // Numbers as every engine writes them; the others have no text.
  { q: 'num:~(".")', expected: [5, 6, 7, 8, 9, 10] },
  { q: 'num:~("^0\.30000000000000004$")', expected: [5] },
  { q: 'num:~("^100000000000000$")', expected: [6] },
  { q: 'num:~("^5000000000$")', expected: [7] },
  { q: 'num:~("^0\.0001$")', expected: [8] },
  { q: 'num:~("^-12\.5$")', expected: [9] },
  { q: 'num:~("^0$")', expected: [10] },
  { q: '-num:~(".")', expected: [1, 2, 3, 4] },
];

// Near misses around a counted gap, with characters of one to four bytes and newlines.
const GAP_PROJECT = '00000000-0000-4000-8000-00000000fe06';
const GAP_PATTERNS = [
  { source: 'error[^\\n]{0,50}timeout', ignoreCase: false },
  { source: 'error.{0,100}timeout', ignoreCase: false },
  { source: 'error.{20,60}timeout', ignoreCase: false },
  { source: '^error.{0,100}timeout', ignoreCase: false },
  { source: 'ERROR.{0,30}(?:Time|fail)', ignoreCase: true },
  { source: 'é[^a]{0,40}東', ignoreCase: false },
  { source: '😀.{5,45}timeout', ignoreCase: false },
];
const GAP_RECORDS = (() => {
  let at = 0;
  const noisy = noise(40_000, 99, 'abcdefgh');
  const parts = ['a', 'é', '東', '😀', ' ', 'b', 'c', 'd', 'z'];
  return Array.from({ length: 200 }, (_, i) => {
    const gap = Array.from({ length: (i * 7) % 130 }, () => parts[noisy.charCodeAt(at++ % noisy.length) % parts.length]).join('');
    const line = i % 7 === 0 ? gap.replace('b', '\n') : gap;
    const tail = i % 11 === 0 ? 'fail' : 'timeout';
    return record({ message: `${i % 13 === 0 ? 'Error' : 'error'}${line}${tail}${i % 5 === 0 ? '\n' : ''}` }, i, GAP_PROJECT);
  });
})();

const regexOf = (source: string, ignoreCase: boolean) => {
  const parsed = parseLogRegex(source.replace(/\\\\/g, '\\'), ignoreCase);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.regex;
};

const matchable = (log: LogRecord): MatchableLog => ({
  message: log.message,
  level: log.level,
  service: log.service,
  // A hostname is a string, as ingestion and live tail read it.
  hostname: typeof log.metadata?.hostname === 'string' ? log.metadata.hostname : null,
  traceId: log.traceId ?? null,
  sessionId: log.sessionId ?? null,
  spanId: log.spanId ?? null,
  metadata: log.metadata ?? null,
});

/** What live tail answers: the shared matcher, with the regex results computed outside it. */
function inMemory(q: string, records: LogRecord[]): number[] {
  const parsed = parseLogQuery(q);
  if (!parsed.ok) throw new Error(`${q}: ${parsed.error.message}`);
  const conditions = logQueryRegexes(parsed.query);
  return records.flatMap((log, i) => {
    const subject = matchable(log);
    const results = conditions.map(({ field, regex }) => {
      const text = regexSubject(subject, field);
      return text !== undefined && new RegExp(toJs(regex)).test(text);
    });
    return matchesLogSearch(subject, parsed.query, results) ? [i + 1] : [];
  });
}

async function search(ctx: ConformanceContext, projectId: string, q: string): Promise<number[]> {
  const parsed = parseLogQuery(q);
  if (!parsed.ok) throw new Error(`${q}: ${parsed.error.message}`);
  const params = mergeCompiledSearch({ projectId, ...range }, compileLogSearch(parsed.query)) as QueryParams;
  const result = await ctx.subject().query({ ...params, limit: 1000, sortOrder: 'asc' });
  const { count } = await ctx.subject().count(params as CountParams);
  expect(count, `count of ${q}`).toBe(result.logs.length);
  return result.logs.map((l) => (l.time.getTime() - BASE) / 1000 + 1);
}

/** Seeded, so a failure repeats. */
function generator(seed: number) {
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)];
  const some = (max: number) => 1 + Math.floor(next() * max);
  // No word here has an English stem in common with another.
  const words = ['alpha', 'bravo', 'delta', 'kilo', 'zulu', 'x1', 'Alpha'];
  const row = (): Row => ({
    message: Array.from({ length: some(4) }, () => pick(words)).join(pick([' ', ' ', '-', ': ', '\n'])),
    level: pick(['info', 'warn', 'error'] as const),
    service: pick(['api', 'db', 'web']),
    ...(next() < 0.5 ? { hostname: pick(['n1', 'n2']) } : {}),
    ...(next() < 0.3 ? { sessionId: pick(['s1', 's2']) } : {}),
    metadata: next() < 0.2 ? {} : { env: pick(['prod', 'dev', '', null, 7, true, ['prod'], { a: 1 }]), n: pick([1, 5, '5', '10', 'x']) },
  });

  const regex = () =>
    pick(['alpha', '^bravo', 'delta$', 'a.p', 'l[ot]a', 'kilo.*zulu', 'x\\d', '\\balpha\\b', '^\\w+$', 'o{1,2}', 'z?', 'al|br', '\\s']);
  const leaf = (): string =>
    pick([
      () => pick(words),
      () => `"${pick(words)} ${pick(words)}"`,
      () => `level:${pick(['info', 'warn', 'error'])}`,
      () => `service:(${pick(['api', 'db'])} OR web)`,
      () => `host:${pick(['n1', 'n2', '*'])}`,
      () => `session:${pick(['s1', 's2'])}`,
      () => `env:${pick(['prod', 'dev', '7', 'true', '*', '*ro*'])}`,
      () => `n:${pick(['5', '>=5', '<10', '*'])}`,
      () => `~${pick(['', 'i'])}("${regex()}")`,
      () => `${pick(['env', 'n', 'service', 'host', 'session'])}:~${pick(['', 'i'])}("${pick(['^p', 'd', '^5$', '1', 'a*', '.'])}")`,
    ])();
  const negated = (term: string): string =>
    // Negated comparisons and contains are not in the grammar: negate a group.
    next() < 0.25 ? (/:[<>]|:\*.+\*|^\(/.test(term) ? `-(${term.replace(/^\((.*)\)$/, '$1')})` : `-${term}`) : term;
  let regexes = 0;
  const group = (depth: number): string => {
    const operand = (): string => {
      if (depth < 3 && next() < 0.3) return negated(group(depth + 1));
      let term = leaf();
      if (term.includes('~') && ++regexes > 4) term = pick(words);
      return negated(term);
    };
    if (next() < 0.35) return `(${Array.from({ length: 2 }, () => `(${operand()})`).join(' OR ').replace(/\(-/g, '(-')})`;
    return `(${Array.from({ length: some(3) }, operand).join(' ')})`;
  };
  const query = (): string => {
    regexes = 0;
    return Array.from({ length: some(2) }, () => group(0)).join(' ');
  };
  return { row, query };
}

export function describeBooleanRegexConformance(ctx: ConformanceContext): void {
  describe('boolean groups and regex', () => {
    const { row, query } = generator(20261221);
    const random = Array.from({ length: 80 }, (_, i) => record(row(), i, RANDOM_PROJECT));
    let seeded: Promise<void> | undefined;
    const seed = () =>
      (seeded ??= (async () => {
        const logs = await ctx.subject().ingest(structuredClone([...RECORDS, ...random, ...EDGE_RECORDS, ...GAP_RECORDS]));
        expect(logs.failed).toBe(0);
      })());

    it.each(CASES)('$q', async ({ q, expected, refusedOn }) => {
      await seed();
      expect(inMemory(q, RECORDS), 'in memory').toEqual(expected);
      if (refusedOn?.includes(ctx.engine)) {
        await expect(search(ctx, PROJECT, q)).rejects.toThrow(RegexNotSupportedError);
        return;
      }
      expect(await search(ctx, PROJECT, q), ctx.engine).toEqual(expected);
    });

    it.each(EDGE_CASES)('values: $q', async ({ q, expected }) => {
      await seed();
      expect(inMemory(q, EDGE_RECORDS), 'in memory').toEqual(expected);
      expect(await search(ctx, EDGE_PROJECT, q), ctx.engine).toEqual(expected);
    });

    // What passes the save-time check and ClickHouse refuses only when asked to run it.
    it('says before a save what the server will not run', async () => {
      await seed();
      const subject = ctx.subject() as unknown as Pick<IReservoir, 'regexProblem'>;
      const ask = (source: string) => subject.regexProblem([regexOf(source, false)]);
      for (const source of ['x.{0,99}[^q]{199}y', 'x.{0,49}[^q]{49}y', 'a.{0,255}b.{0,255}c']) {
        const problem = await ask(source);
        if (ctx.engine === 'clickhouse') expect(problem, source).toMatch(/ClickHouse/);
        else expect(problem, source).toBeNull();
      }
      for (const source of ['error.{0,50}timeout', 'a[ab]{255}c', 'a.{0,255}c', 'error.*timeout']) {
        expect(await ask(source), source).toBeNull();
      }
    });

    it('counted gaps read alike, on whichever engine ClickHouse gives them to', { timeout: 120_000 }, async () => {
      await seed();
      for (const { source, ignoreCase } of GAP_PATTERNS) {
        const q = `~${ignoreCase ? 'i' : ''}("${source}")`;
        const expected = inMemory(q, GAP_RECORDS);
        if (ctx.engine !== 'reference' && engineRegexProblem(ctx.engine, [regexOf(source, ignoreCase)])) continue;
        expect(await search(ctx, GAP_PROJECT, q), q).toEqual(expected);
        expect(expected.length, q).toBeGreaterThan(0);
        expect(expected.length, q).toBeLessThan(GAP_RECORDS.length);
      }
    });

    it('random nested queries return what the matcher returns', { timeout: 240_000 }, async () => {
      await seed();
      let run = 0;
      let matched = 0;
      for (let i = 0; i < 250; i++) {
        const q = query();
        if (!parseLogQuery(q).ok) continue;
        const expected = inMemory(q, random);
        try {
          expect(await search(ctx, RANDOM_PROJECT, q), q).toEqual(expected);
        } catch (err) {
          if (ctx.engine !== 'reference' && err instanceof RegexNotSupportedError) continue;
          throw err;
        }
        run++;
        if (expected.length > 0 && expected.length < random.length) matched++;
      }
      expect(run).toBeGreaterThan(180);
      expect(matched).toBeGreaterThan(60);
    });

    if (ctx.engine !== 'reference') describeRegexLimits(ctx.engine, () => ctx);
  });
}
