import { describe, it, expect, vi, afterEach } from 'vitest';
import { leavesPage, confirmDiscard } from './unsaved-changes';

const at = (pathname: string) => ({ url: { pathname } });

afterEach(() => vi.restoreAllMocks());

describe('leavesPage', () => {
  it('is false for a query only change of the same page', () => {
    expect(leavesPage(at('/dashboard'), at('/dashboard'))).toBe(false);
  });
  it('is true for another page or an unknown target (external link, close)', () => {
    expect(leavesPage(at('/dashboard'), at('/dashboard/logs'))).toBe(true);
    expect(leavesPage(at('/dashboard'), null)).toBe(true);
  });
});

describe('confirmDiscard', () => {
  it('does not ask without changes', () => {
    const spy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    expect(confirmDiscard(false)).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });
  it('follows the answer with changes', () => {
    const spy = vi.spyOn(window, 'confirm');
    spy.mockReturnValueOnce(false);
    expect(confirmDiscard(true)).toBe(false);
    spy.mockReturnValueOnce(true);
    expect(confirmDiscard(true)).toBe(true);
  });
});
