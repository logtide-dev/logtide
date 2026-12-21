import { describe, it, expect } from 'vitest';
import { rowProject, sameScope, scopeKey, scopeList, scopeParam } from './trace-scope';

const org = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }];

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
