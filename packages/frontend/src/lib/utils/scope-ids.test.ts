import { describe, it, expect } from 'vitest';
import { projectIdsParam, resolveScopeIds } from './scope-ids';

const all = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

describe('resolveScopeIds', () => {
  it('expands an empty selection to every project', () => {
    expect(resolveScopeIds([], all)).toEqual(['a', 'b', 'c']);
  });

  it('keeps the selected projects that exist in the organization', () => {
    expect(resolveScopeIds(['b', 'zzz'], all)).toEqual(['b']);
  });

  it('falls back to every project when none of the selection exists', () => {
    expect(resolveScopeIds(['zzz'], all)).toEqual(['a', 'b', 'c']);
  });

  it('is empty when the organization has no projects', () => {
    expect(resolveScopeIds([], [])).toEqual([]);
  });
});

describe('projectIdsParam', () => {
  it('joins ids with commas and leaves a single id alone', () => {
    expect(projectIdsParam(['a', 'b'])).toBe('a,b');
    expect(projectIdsParam('a')).toBe('a');
  });
});
