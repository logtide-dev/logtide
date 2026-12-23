import { describe, expect, it } from 'vitest';
import { INLINE_STEPS, mayMatch, regexShape } from './regex-shape.js';

const cheap = (pattern: string, length: number) => (regexShape(pattern)?.steps(length) ?? Infinity) <= INLINE_STEPS;

describe('what a regular expression needs', () => {
  it.each([
    ['foo.*bar', [['foo'], ['bar']]],
    ['\\\\mojo\\.5688', [['\\mojo.5688']]],
    ['a(?:one|two)b', [['a'], ['one', 'two'], ['b']]],
    ['colou?r', [['colo'], ['r']]],
    ['ab+c', [['a'], ['b'], ['c']]],
    ['x{0,3}yz', [['yz']]],
    ['(foo)?bar', [['bar']]],
    ['one|two\\d', [['one', 'two']]],
    ['one|\\d', []],
    ['(?!foo)bar', [['bar']]],
    ['[abc]def', [['def']]],
    ['^\\x41\\u0042$', [['ab']]],
    ['Straße', [['stra'], ['e']]],
    ['[Rr][uU]n[.][eE]x[ab]', [['run.ex']]],
    ['[^a]b[k-k]', [['b']]],
  ])('%s', (pattern, required) => {
    expect(regexShape(pattern)?.required).toEqual(required);
  });

  it('knows a text that cannot match without running anything', () => {
    const shape = regexShape('echo.*clip.*&&')!;
    expect(mayMatch(shape, 'ECHO x | clip && y')).toBe(true);
    expect(mayMatch(shape, 'echo x && y')).toBe(false);
  });
});

describe('how long a match is at least', () => {
  it.each([
    ['(.){200,}', 200],
    ['a{3}(?:bc|d)?e+', 4],
    ['(?=abc)x|yz', 1],
    ['^\\b$', 0],
    ['(?:ab|c){2,}', 2],
  ])('%s', (pattern, least) => {
    expect(regexShape(pattern)?.minLength).toBe(least);
  });

  it('rules out a text that is too short', () => {
    expect(mayMatch(regexShape('(.){200,}')!, 'x'.repeat(199))).toBe(false);
    expect(mayMatch(regexShape('(.){200,}')!, 'x'.repeat(200))).toBe(true);
  });
});

describe('which regular expressions may run on the calling thread', () => {
  it.each(['^[A-Za-z0-9]{16}$', ':[^ \\\\]', '\\s-k\\s', '://[0-9]{1,3}\\.[0-9]{1,3}'])('%s', (p) => {
    expect(cheap(p, 200)).toBe(true);
  });

  it.each(['(a|aa)+$', '(a+)+$', '(a*)*b', '(.*a){12}', '(?:x?){30}x{30}', '(a|b|ab)*c', '.*.*.*.*=', '([a-z]+)*\\d', '(\\w\\s?){2,40}!', '(a)\\1', '\\p{L}+'])(
    'never %s',
    (p) => {
      expect(cheap(p, 200)).toBe(false);
    }
  );

  it('depends on the length of the text', () => {
    expect(cheap('a.*b', 50)).toBe(true);
    expect(cheap('a.*b', 100_000)).toBe(false);
  });
});

describe('random regular expressions', () => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const pick = <T>(items: T[]) => items[random(items.length)];
  const atom = (depth: number): string =>
    depth > 0 && random(3) === 0
      ? `(${pick(['', '?:', '?=', '?!'])}${expression(depth - 1)})`
      : pick(['a', 'b', 'A', 'ab', '.', '[ab]', '[aA]', '[bB]', '[^a]', '\\w', '\\.', '\\b', '-']);
  const sequence = (depth: number): string =>
    Array.from({ length: 1 + random(4) }, () => {
      const a = atom(depth);
      return /^(\\b|\(\?[=!])/.test(a) ? a : (a.length > 1 && /^\w/.test(a) ? `(?:${a})` : a) + pick(['', '', '', '*', '+', '?', '{2}', '{1,3}', '*?']);
    }).join('');
  const expression = (depth: number): string => (random(4) === 0 ? `${sequence(depth)}|${sequence(depth)}` : sequence(depth));
  const text = (n: number) => Array.from({ length: random(n) }, () => pick(['a', 'b', 'A', 'B', '.', '-', ' '])).join('');

  it('never rules out a text that matches, nor lets a slow one through', () => {
    const wrong: string[] = [];
    let read = 0;
    let matched = 0;
    let slowest = 0;
    const long = ['a'.repeat(300), 'ab'.repeat(150), `${'a'.repeat(299)}!`, 'aB-. '.repeat(60)];
    for (let i = 0; i < 6000; i++) {
      const pattern = expression(2);
      const flags = pick(['', 'i', 'm', 's']);
      const shape = regexShape(pattern);
      if (!shape) continue;
      read++;
      const regex = new RegExp(pattern, flags);
      for (let k = 0; k < 12; k++) {
        const value = text(12);
        if (!regex.test(value)) continue;
        matched++;
        if (!mayMatch(shape, value)) wrong.push(`/${pattern}/${flags} on "${value}"`);
      }
      for (const value of long) {
        if (shape.steps(value.length) > INLINE_STEPS) continue;
        const started = performance.now();
        regex.test(value);
        slowest = Math.max(slowest, performance.now() - started);
      }
    }
    expect(wrong).toEqual([]);
    expect(read).toBeGreaterThan(4000);
    expect(matched).toBeGreaterThan(5000);
    expect(slowest).toBeLessThan(50);
  });
});
