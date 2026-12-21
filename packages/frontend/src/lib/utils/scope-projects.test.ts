import { describe, it, expect } from 'vitest';
import { projectLabel } from './scope-projects';

describe('projectLabel', () => {
  it('names the project, with a fallback for an unknown one', () => {
    expect(projectLabel([{ id: 'a', name: 'Alpha' }], 'a')).toBe('Alpha');
    expect(projectLabel([{ id: 'a', name: 'Alpha' }], 'z')).toBe('Unknown project');
  });
});
