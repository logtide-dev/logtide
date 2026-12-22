import { parseLogRegex, type LogRegex } from '@logtide/shared';
import { describe, expect, it } from 'vitest';
import { engineRegexProblem, mongoRegexProblem, toJs, toPcre, toPostgres, toRe2, usesHyperscan } from './regex-dialect.js';

const regex = (source: string, ignoreCase = false): LogRegex => {
  const r = parseLogRegex(source, ignoreCase);
  if (!r.ok) throw new Error(`${source}: ${r.message}`);
  return r.regex;
};

describe('dialects', () => {
  it('writes the anchors, the dot and the word boundary each engine needs', () => {
    const r = regex('^a.\\b$');
    expect(toRe2(r)).toBe('^a[^\\n]\\b$');
    expect(toPostgres(r)).toBe('^a[^\\n](?:(?<=[0-9A-Za-z_])(?![0-9A-Za-z_])|(?<![0-9A-Za-z_])(?=[0-9A-Za-z_]))$');
    expect(toPcre(r)).toBe('^a[^\\n](?:(?<=[0-9A-Za-z_])(?![0-9A-Za-z_])|(?<![0-9A-Za-z_])(?=[0-9A-Za-z_]))\\z');
  });

  it('writes ignoring case into the pattern', () => {
    expect(toRe2(regex('a1', true))).toBe('[Aa]1');
    expect(toRe2(regex('σ', true))).toBe('[Σσ]');
    expect(toPostgres(regex('[^a-b]', true))).toBe('[^ABab]');
  });

  it('keeps shorthands ASCII', () => {
    expect(toRe2(regex('\\d\\s'))).toBe('[0-9][\\t-\\r ]');
  });

  // The JavaScript form runs without flags, so V8 with `u` on the typed pattern is the reference.
  const sources = ['a.c', '^.$', '[^a]x', '[😀-😂]{2}', '😀+', 'é|\\.', '[\\d\\-_]+$', '(?:ab){2,3}?c', '\\bfoo\\b', 'x|', '.\\w'];
  const values = ['abc', 'a\nc', '😀', '😀😁', '😀😀😀', 'éx', 'bx', 'ax', '12-_', 'ababc', 'foo bar', 'foobar', 'é.', '', '😃a'];

  it.each(sources)('%j matches in JavaScript what it says', (source) => {
    const reference = new RegExp(source.replace('\\-', '\\-'), 'u');
    const js = new RegExp(toJs(regex(source)));
    for (const value of values) expect([value, js.test(value)]).toEqual([value, reference.test(value)]);
  });
});

/** Seeded, so a failure repeats. */
function generator(seed: number) {
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)];
  const atom = () => pick(['a', 'b', 'ab', ' ', '1', '.', '[ab]', '[^a]', '\\d', '\\b', 'ba']);
  const piece = () => {
    const a = atom();
    return a === '\\b' ? a : a + pick(['', '', '', '*', '+', '?', '{2}', '{1,3}', '{2,}', '.*', '.+']);
  };
  const pattern = () =>
    pick(['', '', '^']) + Array.from({ length: 1 + Math.floor(next() * 5) }, piece).join('') + pick(['', '', '$']);
  const value = () =>
    Array.from({ length: Math.floor(next() * 14) }, () => pick(['a', 'b', ' ', '1', '\n', 'ab'])).join('');
  return { pattern, value, pick };
}

describe('MongoDB form', () => {
  it('finds the same values as the typed pattern, however it was rewritten', { timeout: 60_000 }, () => {
    const { pattern, value } = generator(7);
    let checked = 0;
    let gaps = 0;
    for (let i = 0; i < 6000; i++) {
      const source = pattern();
      const parsed = parseLogRegex(source, false);
      if (!parsed.ok || mongoRegexProblem(parsed.regex) !== null) continue;
      // What V8 lacks of PCRE here: atomic groups (none of these need backtracking into them) and \z.
      const written = toPcre(parsed.regex);
      let k = 0;
      const v8 = written
        .replace(/\(\?>(\[\^\\n\]\*\?(?:\\.|\[(?:\\.|[^\]\\])*\]|\(\?:\(\?<=[^|]*\|[^|]*\)\)|[^)])*)\)/g, (_, body) => `(?=(${body}))\\${++k}`)
        .replace(/\\z/g, '$');
      const rewritten = new RegExp(v8);
      const reference = new RegExp(source);
      for (let n = 0; n < 40; n++) {
        const s = value();
        expect([source, written, s, rewritten.test(s)]).toEqual([source, written, s, reference.test(s)]);
      }
      checked++;
      if (written.includes('(?>')) gaps++;
    }
    expect(checked).toBeGreaterThan(1500);
    expect(gaps).toBeGreaterThan(100);
  });

  it.each([
    'user [0-9]+ failed', '^/api/v[0-9]+/', '[0-9]+ms', 'took [0-9]{4,}ms', 'timeout.*retry', 'a.*b.+c$', '^GET .*/health',
    '(a+)+$', 'a{0,255}a{0,255}b', 'timeout.{0,100}retry', '\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}', '(?:GET|POST) /', 'a+$', 'status=\\d{3}', 'failed: .*', '\\bERROR\\b',
    '(foo|bar) baz', 'id=[0-9a-f]+ ok',
  ])('runs %j', (source) => {
    expect(mongoRegexProblem(regex(source))).toBeNull();
  });

  it.each([
    'x(a+)+$', 'x(?:ab)+c', '!(?:a|b)*!', 'x[^z]*x[^z]*z', '^a*a*a*a*b', 'a.*b[0-9]+x', '(?:a|a){30}', 'xa{0,255}a{0,255}a{0,9}b',
    'id=[^ ]+ ok', 'a[ab]*c', '!.{0,100}x.{0,100}y', 'timeout.{0,200}retry', '(?:a|b){250}[ab]{250}c',
  ])('refuses %j', (source) => {
    expect(mongoRegexProblem(regex(source))).toMatch(/MongoDB/);
    expect(() => toPcre(regex(source))).toThrow(RangeError);
  });
});

describe('repeats of characters outside ASCII', () => {
  // ClickHouse requires the bytes of a bare `é?` in every match, so it finds nothing for "caf".
  it.each([
    ['café?', false, 'caf(?:é)?'],
    ['^café*$', false, '^caf(?:é)*$'],
    ['a東{0,2}', false, 'a(?:東){0,2}'],
    ['😀{0,2}', true, '(?:😀){0,2}'],
    ['é+', false, '(?:é)+'],
    ['a\\.?b?[é]?', false, 'a\\.?b?(?:é)?'],
  ])('%j is written in a group', (source, ignoreCase, written) => {
    expect(toRe2(regex(source, ignoreCase))).toBe(written);
  });
});

describe('time spent on the main thread', () => {
  const timed = (run: () => void): number => {
    const start = performance.now();
    run();
    return performance.now() - start;
  };
  // Distinct uncased characters, each optional, ignoring case.
  const optional = (k: number): LogRegex =>
    regex(`^${Array.from({ length: 236 }, (_, i) => `${String.fromCodePoint(0x4e00 + i * 2 + k)}?`).join('')}!`, true);

  it('checks four long patterns quickly', () => {
    const four = [0, 1, 2, 3].map(optional);
    for (const engine of ['mongodb', 'clickhouse', 'timescale'] as const) {
      expect(timed(() => engineRegexProblem(engine, four))).toBeLessThan(1000);
    }
  });

  it('spends one budget on the automata of a query', () => {
    const five = [0, 1, 2, 3, 4].map((k) => regex(`e${k}(?:a?b?c?d?){190}z`));
    expect(timed(() => engineRegexProblem('clickhouse', five))).toBeLessThan(1000);
  });
});

describe('MongoDB cost of one start position', () => {
  it.each(['x.{0,99}[^q]{199}y', 'x.{0,49}[^q]{49}y', 'x.{0,100}yy|z.{0,100}ww|v.{0,100}kk|u.{0,100}jj|t.{0,100}hh|s.{0,100}gg|r.{0,100}ff|n.{0,100}mm'])(
    'refuses %j',
    (source) => {
      expect(mongoRegexProblem(regex(source))).toMatch(/MongoDB/);
    },
  );

  it.each(['a.{0,100}c', 'timeout.{0,100}retry', 'error.{0,50}timeout', 'x[ab]{200}y'])('runs %j', (source) => {
    expect(mongoRegexProblem(regex(source))).toBeNull();
  });
});

describe('engineRegexProblem', () => {
  it.each([
    'user [0-9]+ failed', 'timeout.*retry', 'a.*a.*a.*b', '^/api/v[0-9]+/', '\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}',
    '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'timeout.{0,20}retry', '[ab]{255}', '(a+)+$', 'a{255}b',
    '^a[ab]{200}c', '\\bERROR\\b', 'failed (\\w+ ){1,4}times',
  ])('ClickHouse runs %j', (source) => {
    expect(engineRegexProblem('clickhouse', [regex(source)])).toBeNull();
  });

  it.each(['a[ab]{255}c', '[ab]*a[ab]{200}c', 'a.{0,100}b', 'error.{0,50}timeout', '(?:a|b)*a(?:a|b){20}c'])(
    'ClickHouse gives %j, whose automaton explodes, to Hyperscan',
    (source) => {
      const start = performance.now();
      expect(usesHyperscan(regex(source))).toBe(true);
      expect(engineRegexProblem('clickhouse', [regex(source)])).toBeNull();
      expect(performance.now() - start).toBeLessThan(1000);
    },
  );

  it.each(['^.*a.{0,100}b', 'a.{0,100}b$', '\\ba.{0,100}b', '(?:^x|a).{0,100}b'])(
    'ClickHouse refuses %j: it explodes and Hyperscan cannot take its anchor',
    (source) => {
      expect(engineRegexProblem('clickhouse', [regex(source)])).toMatch(/ClickHouse/);
    },
  );

  it('leaves to RE2 what RE2 runs well', () => {
    expect(usesHyperscan(regex('error.*timeout'))).toBe(false);
    // Anchored, there is one start position to follow.
    expect(usesHyperscan(regex('^q[^z]{0,100}qz'))).toBe(false);
    expect(engineRegexProblem('clickhouse', [regex('^q[^z]{0,100}qz')])).toBeNull();
  });

  it('leaves the other engines to their own rules', () => {
    expect(engineRegexProblem('timescale', [regex('x(a+)+$'), regex('a[ab]{255}c')])).toBeNull();
    expect(engineRegexProblem('mongodb', [regex('a'), regex('x(a+)+$')])).toMatch(/MongoDB/);
  });
});

describe('PostgreSQL optional positions', () => {
  it.each(['(?:a?b?c?d?){249}z', '(?:a?){255}(?:a?){255}z', '(?:[^a]{0,9}b?){100}z', '(?:a?b?c?d?){100}z', '(?:a|){249}(?:b|){249}z'])(
    'refuses %j',
    (source) => {
      expect(engineRegexProblem('timescale', [regex(source)])).toMatch(/PostgreSQL/);
    },
  );

  it.each(['(?:a?b?c?d?){50}z', 'a.{0,255}c', '[ab]{255}[ab]{255}c', '(?:\\w+\\s?){1,50}z', 'x(a+)+$', 'error.{0,200}timeout'])(
    'runs %j',
    (source) => {
      expect(engineRegexProblem('timescale', [regex(source)])).toBeNull();
    },
  );

  it('counts them over the whole query', () => {
    expect(engineRegexProblem('timescale', [regex('a.{0,200}b'), regex('c.{0,200}d')])).toMatch(/PostgreSQL/);
  });
});
