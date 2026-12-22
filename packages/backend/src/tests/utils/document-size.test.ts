import { describe, it, expect } from 'vitest';
import yaml from 'js-yaml';
import { DocumentTooLargeError, loadYaml, writtenOutBytes } from '../../utils/document-size.js';

const MB = 1024 * 1024;

/** `count` references to one list of `size` strings. */
const repeated = (size: number, count: number) =>
  `a: &a [${Array(size).fill('item').join(', ')}]\nb:\n${'  - *a\n'.repeat(count)}`;

/** Runs `body` and says how long it took and how much the heap grew. */
function measure(body: () => unknown): { ms: number; heapMb: number; error: unknown } {
  const before = process.memoryUsage().heapUsed;
  const start = performance.now();
  let error: unknown;
  try {
    body();
  } catch (e) {
    error = e;
  }
  return { ms: performance.now() - start, heapMb: (process.memoryUsage().heapUsed - before) / MB, error };
}

/**
 * Keys that are lists of references, each below the limit, so that the parser
 * would turn every one into a long string of its own.
 */
const listKeys = (length: number) => {
  const long = `s: &s ${'x'.repeat(length)}\n`;
  const key = (i: number) => `[*s, *s, *s, *s, k${i}]`;
  const many = <T>(line: (i: number) => T) => Array.from({ length: 300 }, (_, i) => line(i));
  return {
    'list items': `${long}a:\n${many((i) => `  - ? ${key(i)}\n    : 1\n`).join('')}`,
    'one mapping': `${long}a:\n${many((i) => `  ? ${key(i)}\n  : 1\n`).join('')}`,
    'pairs inside a list': `${long}a: [${many((i) => `? ${key(i)} : 1`).join(', ')}]\n`,
    'one list referred to again': `${long}l: &l [*s, *s, *s, *s]\na: [${many(() => '? *l : 1').join(', ')}]\n`,
  };
};

/** The limits of a dashboard, of a pipeline and of a Sigma rule, with a text that fits under each. */
const KEY_CASES = [
  ['dashboard', 2 * MB, 400_000],
  ['pipeline', MB, 200_000],
  ['Sigma', 256 * 1024, 50_000],
] as const;

describe('loadYaml', () => {
  it.each(KEY_CASES)('refuses lists used as keys before they fill the memory: %s', (_name, limit, length) => {
    for (const [shape, text] of Object.entries(listKeys(length))) {
      const { ms, heapMb, error } = measure(() => loadYaml(text, { maxWrittenBytes: limit }));
      expect(error, shape).toBeInstanceOf(DocumentTooLargeError);
      expect(ms, shape).toBeLessThan(1000);
      expect(heapMb, shape).toBeLessThan(100);
    }
  });

  // The value of a pair inside a list closes nothing either: its size is taken
  // when the list that holds the pair closes.
  it('refuses nested references given as the value of a pair, quickly', () => {
    const levels = Array.from(
      { length: 8 },
      (_, i) => `a${i + 1}: &a${i + 1} [k: *a${i}, ${Array(9).fill(`k: *a${i}`).join(', ')}]\n`,
    );
    const text = `a0: &a0 [${Array(10).fill('item').join(', ')}]\n${levels.join('')}`;
    const { ms, heapMb, error } = measure(() => loadYaml(text, { maxWrittenBytes: 2 * MB }));
    expect(error).toBeInstanceOf(DocumentTooLargeError);
    expect(ms).toBeLessThan(1000);
    expect(heapMb).toBeLessThan(100);
  });

  it('accepts a rule and a dashboard as large as they honestly get', () => {
    // The largest SigmaHQ rule is a list of drivers of about 233 KB.
    const drivers = Array.from({ length: 6000 }, (_, i) => `      - '\\\\driver${String(i).padStart(5, '0')}.sys'\n`);
    const rule = `title: Drivers\ndetection:\n  selection:\n    ImageLoaded|endswith:\n${drivers.join('')}  condition: selection\n`;
    expect(Buffer.byteLength(rule)).toBeGreaterThan(150_000);
    expect(() => loadYaml(rule, { maxWrittenBytes: 256 * 1024 })).not.toThrow();

    const ids = Array(200).fill('b0000000-0000-4000-8000-000000000001');
    const panels = Array.from({ length: 100 }, (_, i) => ({ id: `p${i}`, config: { ruleIds: [...ids] } }));
    const board = yaml.dump({ name: 'Full', panels }, { noRefs: true });
    expect(() => loadYaml(board, { maxWrittenBytes: 2 * MB, maxTextBytes: MB })).not.toThrow();
  });

  it('reads an ordinary document, aliases included', () => {
    const text = 'x: &x {a: 1, b: [2, 3]}\ny: *x\nz: [*x, *x]\nwhen: 2026-01-01\nempty:\n';
    expect(loadYaml(text, { maxWrittenBytes: MB })).toEqual(yaml.load(text));
  });

  it('accepts a document just under the limit and refuses one just over', () => {
    const list = (n: number) => `[${Array(n).fill('abcd').join(', ')}]`;
    const bytes = writtenOutBytes(yaml.load(list(100)), MB);
    expect(() => loadYaml(list(100), { maxWrittenBytes: bytes })).not.toThrow();
    expect(() => loadYaml(list(101), { maxWrittenBytes: bytes })).toThrow(DocumentTooLargeError);
  });

  it('limits the text and names the limit', () => {
    const options = { maxTextBytes: 1024, maxWrittenBytes: MB };
    expect(() => loadYaml(`a: ${'x'.repeat(1021)}`, options)).not.toThrow();
    expect(() => loadYaml(`a: ${'x'.repeat(1022)}`, options)).toThrow('larger than 1 KB');
  });

  it.each([
    ['many references to one list', repeated(2000, 20000)],
    ['a list of references used as a key', `s: &s ${'x'.repeat(100_000)}\n? [${Array(20000).fill('*s').join(', ')}]\n: 1\n`],
    ['a list that holds itself', 'a: &a [*a, *a]\n'],
    ['deep nesting', `${'['.repeat(60)}${']'.repeat(60)}`],
    ['many small lists around one large one', `a: &a [${Array(5000).fill('item').join(', ')}]\nb:\n${'  - [*a]\n'.repeat(20000)}`],
  ])('refuses %s, quickly and without filling the memory', (_name, text) => {
    const { ms, heapMb, error } = measure(() => loadYaml(text, { maxWrittenBytes: 2 * MB }));
    expect(error).toBeInstanceOf(DocumentTooLargeError);
    expect((error as Error).message).toContain('more than 2 MB');
    expect(ms).toBeLessThan(2000);
    expect(heapMb).toBeLessThan(150);
  });
});
