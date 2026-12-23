import { describe, it, expect } from 'vitest';
import { readDefinition } from './rule-definition';

describe('readDefinition', () => {
  it('puts fields, modifiers and lists of values in words', () => {
    const d = readDefinition({
      selection: { 'process.name|endswith': ['/nc', '/ncat'], user: 'root', 'cmd|contains|all': ['-e', 'sh'] },
      condition: 'selection',
    });
    expect(d.condition).toBe('selection');
    expect(d.single).toBe(true);
    expect(d.parts).toEqual([
      {
        name: 'selection',
        ways: [
          [
            { field: 'process.name', how: 'ends with', values: ['/nc', '/ncat'], all: false },
            { field: 'user', how: 'is', values: ['root'], all: false },
            { field: 'cmd', how: 'contains', values: ['-e', 'sh'], all: true },
          ],
        ],
      },
    ]);
  });

  it('reads keywords and lists of maps as ways, any of which is enough', () => {
    const d = readDefinition({ keywords: ['Failed password', 'Invalid user'], other: [{ a: 1 }, { 'b|re': '^x' }], condition: 'keywords or other' });
    expect(d.single).toBe(false);
    expect(d.parts[0]).toEqual({ name: 'keywords', ways: [[{ field: null, how: 'contains', values: ['Failed password', 'Invalid user'], all: false }]] });
    expect(d.parts[1].ways).toHaveLength(2);
    expect(d.parts[1].ways[1][0]).toMatchObject({ field: 'b', how: 'matches the pattern' });
  });

  it('keeps empty values, existence, unknown modifiers and time windows', () => {
    const d = readDefinition({
      s: { a: null, b: '', 'c|exists': false, 'd|windash|contains': 'x', 'e|gte': 5 },
      condition: ['s', '1 of s*'],
      timeframe: '5m',
    });
    expect(d.parts[0].ways[0].map((i) => [i.how, i.values])).toEqual([
      ['is empty', []],
      ['is empty', []],
      ['is missing', []],
      ['contains (windash)', ['x']],
      ['is at least', ['5']],
    ]);
    expect(d.condition).toBe('s or 1 of s*');
    expect(d.timeframe).toBe('5m');
  });

  it('survives anything', () => {
    for (const x of [null, undefined, [], 'text', { condition: 3 }]) expect(readDefinition(x).parts).toEqual([]);
  });
});
