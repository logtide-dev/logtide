import { describe, it, expect } from 'vitest';
import { explicitScopeIds, projectIdsParam, resolveScopeIds } from './scope-ids';

const all = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

describe('resolveScopeIds', () => {
  it('expands an empty selection to every project', () => {
    expect(resolveScopeIds([], all)).toEqual(['a', 'b', 'c']);
  });

  it('keeps the selected projects that exist in the organization, in the order picked', () => {
    expect(resolveScopeIds(['b', 'zzz'], all)).toEqual(['b']);
    expect(resolveScopeIds(['c', 'a'], all)).toEqual(['c', 'a']);
  });

  it('falls back to every project when none of the selection exists', () => {
    expect(resolveScopeIds(['zzz'], all)).toEqual(['a', 'b', 'c']);
  });

  it('is empty when the organization has no projects', () => {
    expect(resolveScopeIds([], [])).toEqual([]);
  });
});

describe('explicitScopeIds', () => {
  it('is empty for an empty selection (= all projects), not every id', () => {
    expect(explicitScopeIds([], all)).toEqual([]);
  });

  it('keeps only the selected ids that exist, empty when none does', () => {
    expect(explicitScopeIds(['c', 'zzz', 'a'], all)).toEqual(['c', 'a']);
    expect(explicitScopeIds(['zzz'], all)).toEqual([]);
  });

  it('is empty until the projects are known', () => {
    expect(explicitScopeIds(['a'], [])).toEqual([]);
  });
});

describe('projectIdsParam', () => {
  it('joins ids with commas and leaves a single id alone', () => {
    expect(projectIdsParam(['a', 'b'])).toBe('a,b');
    expect(projectIdsParam('a')).toBe('a');
  });
});
