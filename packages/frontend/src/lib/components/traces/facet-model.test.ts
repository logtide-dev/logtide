import { describe, it, expect } from 'vitest';
import { withSelected, canExclude } from './facet-model';

const vals = (n: number) => Array.from({ length: n }, (_, i) => ({ value: `v${i}`, count: n - i }));

describe('withSelected', () => {
  it('returns the list unchanged when nothing is selected', () => {
    const list = vals(3);
    expect(withSelected(list, [])).toEqual(list);
  });

  it('keeps selected values that are present', () => {
    expect(withSelected(vals(3), ['v1'])).toEqual(vals(3));
  });

  it('adds selected values missing from the list with count 0, once', () => {
    const out = withSelected(vals(2), ['gone', 'v0', 'gone']);
    expect(out).toEqual([...vals(2), { value: 'gone', count: 0 }]);
  });

  it('does not mutate its input', () => {
    const list = vals(2);
    withSelected(list, ['x']);
    expect(list).toHaveLength(2);
  });
});

describe('canExclude', () => {
  it('is true below the limit', () => {
    expect(canExclude(vals(19), 20)).toBe(true);
    expect(canExclude([], 20)).toBe(true);
  });

  it('is false when the list may be truncated', () => {
    expect(canExclude(vals(20), 20)).toBe(false);
    expect(canExclude(vals(100), 100)).toBe(false);
    expect(canExclude(vals(25), 20)).toBe(false);
  });
});
