import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({ beforeNavigate: vi.fn(), goto: vi.fn() }));
vi.mock('$app/navigation', () => ({ beforeNavigate: m.beforeNavigate, goto: m.goto }));
vi.mock('svelte', () => ({ onMount: vi.fn() }));

import { leavesPage, guardUnsavedChanges } from './unsaved-changes';

const at = (pathname: string) => ({ url: { pathname } });

describe('leavesPage', () => {
  it('is false for a query only change of the same page', () => {
    expect(leavesPage(at('/dashboard'), at('/dashboard'))).toBe(false);
  });
  it('is true for another page or an unknown target (external link, close)', () => {
    expect(leavesPage(at('/dashboard'), at('/dashboard/logs'))).toBe(true);
    expect(leavesPage(at('/dashboard'), null)).toBe(true);
  });
});

describe('guardUnsavedChanges', () => {
  beforeEach(() => vi.clearAllMocks());

  function setup(dirty: boolean) {
    const ask = vi.fn();
    guardUnsavedChanges(() => dirty, ask);
    const guard = m.beforeNavigate.mock.calls.at(-1)![0] as (nav: any) => void;
    return { ask, guard };
  }
  const nav = (to: string | null, extra: Record<string, unknown> = {}) => ({
    cancel: vi.fn(),
    willUnload: false,
    from: at('/dashboard'),
    to: to === null ? null : { url: new URL(to, 'http://localhost') },
    ...extra,
  });

  it('lets a clean page go', () => {
    const { ask, guard } = setup(false);
    const n = nav('/dashboard/logs');
    guard(n);
    expect(n.cancel).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });

  it('never asks for a query only change of the same page', () => {
    const { ask, guard } = setup(true);
    const n = nav('/dashboard?tab=2');
    guard(n);
    expect(n.cancel).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });

  it('cancels, asks, and goes to the target (query and hash kept) once confirmed', () => {
    const { ask, guard } = setup(true);
    const n = nav('/dashboard/logs?x=1#top');
    guard(n);
    expect(n.cancel).toHaveBeenCalled();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(m.goto).not.toHaveBeenCalled();

    ask.mock.calls[0][0]();
    expect(m.goto).toHaveBeenCalledWith('/dashboard/logs?x=1#top');

    // The navigation started by the confirmation passes once, then the guard is armed again.
    const again = nav('/dashboard/logs?x=1#top');
    guard(again);
    expect(again.cancel).not.toHaveBeenCalled();
    const next = nav('/dashboard/alerts');
    guard(next);
    expect(next.cancel).toHaveBeenCalled();
  });

  it('stays put when the dialog is dismissed', () => {
    const { ask, guard } = setup(true);
    guard(nav('/dashboard/logs'));
    expect(ask).toHaveBeenCalled();
    expect(m.goto).not.toHaveBeenCalled();
  });

  it('hands reload and close to the browser prompt without a dialog', () => {
    const { ask, guard } = setup(true);
    const n = nav(null, { willUnload: true });
    guard(n);
    expect(n.cancel).toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });
});
