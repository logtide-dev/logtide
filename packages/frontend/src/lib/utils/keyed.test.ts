import { describe, it, expect } from 'vitest';
import { keyed } from './keyed';

describe('keyed', () => {
  const keys = (items: string[][]) => keyed(items, (i) => i).map((x) => x.key);

  it('never repeats a key, also for equal or look-alike identities', () => {
    const all = keys([['a', 'b'], ['a', 'b'], ['a', 'b'], ['ab', ''], ['a', 'b#1'], ['a","b']]);
    expect(new Set(all).size).toBe(all.length);
  });

  it('keeps the key of a row when others are added after it', () => {
    expect(keys([['a'], ['b']])).toEqual(keys([['a'], ['b'], ['a']]).slice(0, 2));
  });
});
