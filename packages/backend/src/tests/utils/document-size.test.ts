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

describe('loadYaml', () => {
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
