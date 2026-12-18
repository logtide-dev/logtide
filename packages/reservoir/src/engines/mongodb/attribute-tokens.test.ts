import { describe, expect, it } from 'vitest';
import type { MetadataFilter } from '../../core/types.js';
import { ATTRIBUTE_TOKENS_FIELD, attributeTokenClauses, attributeTokens } from './attribute-tokens.js';

const DAY = 86_400_000;
const T = new Date(Date.UTC(2026, 0, 13, 23, 30));
const eq = (key: string, value: string): MetadataFilter => ({ key, op: 'equals', value, include_missing: false });

const asked = (filter: MetadataFilter, from = T, to = T): (number | null)[] | null => {
  const [clause] = attributeTokenClauses([filter], from, to);
  return clause ? clause[ATTRIBUTE_TOKENS_FIELD].$in : null;
};
/** Whether the clause of `key equals value` finds a span with these attributes. */
const finds = (attributes: Record<string, unknown>, key: string, value: string, time = T): boolean => {
  const tokens = attributeTokens(attributes, time);
  return asked(eq(key, value))!.some((t) => t !== null && tokens.includes(t));
};

describe('attribute tokens', () => {
  it('the stored format does not change', () => {
    // Stored spans keep their tokens: a different number here loses them.
    expect(attributeTokens({ 'user.id': 'u-123', n: 500, ok: true }, T)).toEqual([5625924752688269, 5625786586491151, 5625692817718994]);
  });

  it('finds strings, numbers and booleans by their text, literal and nested', () => {
    expect(finds({ 'user.id': '123' }, 'user.id', '123')).toBe(true);
    expect(finds({ 'user.id': 123 }, 'user.id', '123')).toBe(true);
    expect(finds({ user: { id: 123 } }, 'user.id', '123')).toBe(true);
    expect(finds({ a: { 'b.c': { d: true } } }, 'a.b.c.d', 'true')).toBe(true);
    expect(finds({ 'user.id': '1234' }, 'user.id', '123')).toBe(false);
    expect(finds({ 'user.id2': '123' }, 'user.id', '123')).toBe(false);
  });

  it('finds numbers under every text they may have', () => {
    const cases: [number, string[]][] = [
      [1.5, ['1.5']], [1e-7, ['1e-7', '1e-07']], [1e16, ['1e+16', '10000000000000000']], [-0, ['0', '-0']], [0, ['0']],
      [9007199254740991, ['9007199254740991']], [-9007199254740991, ['-9007199254740991']], [1700000000000, ['1700000000000']],
      [NaN, ['NaN']], [Infinity, ['Infinity', 'inf']], [-Infinity, ['-Infinity', '-inf']],
    ];
    for (const [stored, texts] of cases) for (const text of texts) expect(finds({ n: stored }, 'n', text), `${stored} as ${text}`).toBe(true);
    // Large integers are told apart: ids are often numbers.
    expect(finds({ n: 1700000000000 }, 'n', '1700000000001')).toBe(false);
  });

  it('a span with more values than it keeps is always a candidate', () => {
    const many = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${i}`, `v${i}`]));
    expect(attributeTokens(many, T)).toHaveLength(1);
    expect(finds(many, 'k499', 'v499')).toBe(true);
    expect(finds({ deep: many }, 'deep.k499', 'v499')).toBe(true);
  });

  it('asks for one day after the other, and for the spans without tokens', () => {
    const range = asked(eq('user.id', 'u'), new Date(T.getTime() - 2 * DAY), new Date(T.getTime() + DAY))!;
    expect(range[0]).toBeNull();
    for (const offset of [-2, -1, 0, 1]) {
      expect(range).toContain(attributeTokens({ 'user.id': 'u' }, new Date(T.getTime() + offset * DAY))[0]);
    }
    expect(range).not.toContain(attributeTokens({ 'user.id': 'u' }, new Date(T.getTime() - 3 * DAY))[0]);
    expect(range).not.toContain(attributeTokens({ 'user.id': 'u' }, new Date(T.getTime() + 2 * DAY))[0]);
  });

  it('before 1970 and far from today the tokens stay whole numbers', () => {
    for (const time of [new Date(-DAY * 3.5), new Date(Date.UTC(2100, 0, 1))]) {
      const [token] = attributeTokens({ a: 'b' }, time);
      expect(Number.isSafeInteger(token) && token >= 0).toBe(true);
      expect(asked(eq('a', 'b'), time, time)).toContain(token);
    }
  });

  it('in asks for every value', () => {
    const tokens = asked({ key: 'a', op: 'in', values: ['x', 'y'], include_missing: false })!;
    for (const v of ['x', 'y']) expect(tokens).toContain(attributeTokens({ a: v }, T)[0]);
  });

  it('gives no clause where the tokens have no answer', () => {
    expect(attributeTokenClauses([
      { key: 'a', op: 'not_equals', value: 'x', include_missing: true },
      { key: 'a', op: 'contains', value: 'x', include_missing: false },
      { key: 'a', op: 'exists', include_missing: false },
      { key: 'a', op: 'in', values: [], include_missing: false },
      eq('http.request.method', 'GET'),
      eq('a', 'x'.repeat(257)),
    ], T, T)).toEqual([]);
    // Not stored either.
    expect(attributeTokens({ 'http.request.method': 'GET', http: { request: { method: 'GET' } }, a: 'x'.repeat(257), b: null, c: ['x'], d: {} }, T)).toEqual([]);
    expect(attributeTokens(null, T)).toEqual([]);
    expect(asked({ key: 'a', op: 'in', values: Array.from({ length: 3000 }, (_, i) => `v${i}`), include_missing: false })).toBeNull();
    expect(asked(eq('a', 'x'), T, new Date(T.getTime() - DAY))).toBeNull();
  });
});
