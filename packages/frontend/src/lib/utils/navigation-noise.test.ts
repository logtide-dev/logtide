import { describe, it, expect } from 'vitest';
import { isStoppedNavigation } from './navigation-noise';

describe('isStoppedNavigation', () => {
  it('matches only the two messages of a stopped navigation', () => {
    expect(isStoppedNavigation(new Error('navigation cancelled'))).toBe(true);
    expect(isStoppedNavigation(new Error('navigation aborted'))).toBe(true);
    expect(isStoppedNavigation(new Error('navigation failed'))).toBe(false);
    expect(isStoppedNavigation(new Error('Request navigation aborted by server'))).toBe(false);
    expect(isStoppedNavigation('navigation cancelled')).toBe(false);
  });
});
