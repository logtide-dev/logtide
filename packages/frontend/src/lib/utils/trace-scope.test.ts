import { describe, it, expect } from 'vitest';
import { resolveScopeIds, rowProject, sameScope, scopeKey, scopeList, scopeParam } from './trace-scope';

const org = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }];

describe('resolveScopeIds', () => {
  it('an empty selection is every project of the organization', () => {
    expect(resolveScopeIds([], org)).toEqual(['p1', 'p2', 'p3']);
  });

  it('keeps the selected projects, in the order picked', () => {
    expect(resolveScopeIds(['p3', 'p1'], org)).toEqual(['p3', 'p1']);
  });

  it('drops ids the organization does not have, and falls back to all when none is left', () => {
    expect(resolveScopeIds(['p2', 'gone'], org)).toEqual(['p2']);
    expect(resolveScopeIds(['gone'], org)).toEqual(['p1', 'p2', 'p3']);
  });

  it('is empty until the projects are known', () => {
    expect(resolveScopeIds(['p1'], [])).toEqual([]);
  });
});

describe('scope identity', () => {
  it('does not depend on order or repeats', () => {
    expect(scopeKey(['b', 'a', 'a'])).toBe('a,b');
    expect(sameScope(['a', 'b'], ['b', 'a'])).toBe(true);
    expect(sameScope(['a'], ['a', 'b'])).toBe(false);
  });

  it('treats an id as a one item list and nothing as empty', () => {
    expect(scopeList('a')).toEqual(['a']);
    expect(scopeList(null)).toEqual([]);
    expect(sameScope('a', ['a'])).toBe(true);
    expect(sameScope(null, [])).toBe(true);
  });
});

describe('scopeParam', () => {
  it('sends one project as the plain id and several as the list', () => {
    expect(scopeParam(['p1'])).toBe('p1');
    expect(scopeParam(['p1', 'p2'])).toEqual(['p1', 'p2']);
  });
});

describe('rowProject', () => {
  it('uses the project of the row, whatever the scope', () => {
    expect(rowProject({ project_id: 'p2' }, ['p1'])).toBe('p2');
    expect(rowProject({ project_id: 'p2' }, ['p1', 'p2'])).toBe('p2');
  });

  it('falls back to the only project in scope', () => {
    expect(rowProject({}, ['p1'])).toBe('p1');
    expect(rowProject(undefined, ['p1'])).toBe('p1');
  });

  it('is unknown for a row without a project among several', () => {
    expect(rowProject({ project_id: null }, ['p1', 'p2'])).toBeNull();
  });
});
