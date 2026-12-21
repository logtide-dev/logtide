import { describe, it, expect } from 'vitest';
import { projectBoundaries } from './span-projects';

const span = (span_id: string, parent_span_id: string | null, project_id?: string) => ({ span_id, parent_span_id, project_id });

describe('projectBoundaries', () => {
  it('is empty when the trace is in one project', () => {
    expect(projectBoundaries([span('a', null, 'web'), span('b', 'a', 'web')]).size).toBe(0);
    expect(projectBoundaries([span('a', null), span('b', 'a')]).size).toBe(0);
  });

  it('marks the roots and the spans whose parent is in another project', () => {
    const out = projectBoundaries([
      span('a', null, 'web'),
      span('b', 'a', 'web'),
      span('c', 'b', 'api'),
      span('d', 'c', 'api'),
      span('e', 'missing', 'api'),
    ]);
    expect([...out].sort()).toEqual(['a', 'c', 'e']);
  });
});
