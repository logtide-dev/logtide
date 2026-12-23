import { describe, expect, it } from 'vitest';
import { cleanJson, inspectJson, MAX_JSON_DEPTH, storableText } from './storable.js';

const nested = (levels: number): unknown => JSON.parse('{"a":'.repeat(levels) + '1' + '}'.repeat(levels));

describe('storableText', () => {
  it.each([
    ['plain é 😀', 'plain é 😀'],
    ['a\0b', 'ab'],
    ['cut \ud83d', 'cut \ufffd'],
    ['\udc00\0\ud83d\ude00', '\ufffd😀'],
  ])('%j', (text, expected) => expect(storableText(text)).toBe(expected));
});

describe('inspectJson and cleanJson', () => {
  it('leaves what can be stored alone', () => {
    const value = { a: ['😀', 1, null, { b: true }], at: new Date(0) };
    expect(inspectJson(value)).toBe('clean');
    expect(cleanJson(value)).toEqual(value);
  });

  it.each([
    ['a text', { a: ['x\0'] }, { a: ['x'] }],
    ['a key', { 'k\0': 1, '\ud83d': 2 }, { k: 1, '\ufffd': 2 }],
    ['two keys that become one: the one sent like that stays', { 'k\0': 1, k: 2, z: 3 }, { k: 2, z: 3 }],
    ['a bigint', { n: 10n }, { n: '10' }],
    ['__proto__', JSON.parse('{"__proto__":{"x":1},"a":1}'), { a: 1 }],
  ])('cleans %s', (_name, value, expected) => {
    expect(inspectJson(value)).toBe('unsafe');
    const cleaned = cleanJson(value);
    expect(cleaned).toEqual(expected);
    expect(inspectJson(cleaned)).toBe('clean');
    expect(() => JSON.stringify(cleaned)).not.toThrow();
  });

  it('refuses what is nested too deep, without overflowing the stack', () => {
    expect(inspectJson(nested(MAX_JSON_DEPTH))).toBe('clean');
    expect(inspectJson(nested(MAX_JSON_DEPTH + 1))).toBe('too_deep');
    expect(inspectJson(nested(200_000))).toBe('too_deep');
    expect(inspectJson({ 'a\0': 1, b: nested(MAX_JSON_DEPTH) })).toBe('too_deep');
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(inspectJson(loop)).toBe('too_deep');
  });
});
