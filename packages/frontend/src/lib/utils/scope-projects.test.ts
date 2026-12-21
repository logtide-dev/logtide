import { describe, it, expect } from 'vitest';
import { resolveScopeProjectIds } from './scope-projects';

const projects = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

describe('resolveScopeProjectIds', () => {
  it('empty selection means every project', () => {
    expect(resolveScopeProjectIds([], projects)).toEqual(['a', 'b', 'c']);
  });
  it('keeps the selected projects', () => {
    expect(resolveScopeProjectIds(['b', 'a'], projects)).toEqual(['b', 'a']);
  });
  it('drops ids outside the organization, all projects when none is left', () => {
    expect(resolveScopeProjectIds(['x', 'c'], projects)).toEqual(['c']);
    expect(resolveScopeProjectIds(['x'], projects)).toEqual(['a', 'b', 'c']);
  });
  it('no projects, nothing', () => {
    expect(resolveScopeProjectIds(['a'], [])).toEqual([]);
  });
});

import { projectLabel } from './scope-projects';

describe('projectLabel', () => {
  it('names the project, with a fallback for an unknown one', () => {
    expect(projectLabel([{ id: 'a', name: 'Alpha' }], 'a')).toBe('Alpha');
    expect(projectLabel([{ id: 'a', name: 'Alpha' }], 'z')).toBe('Unknown project');
  });
});
