import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { get } from 'svelte/store';

const gotoMock = vi.fn();
vi.mock('$app/navigation', () => ({ goto: (...args: unknown[]) => gotoMock(...args) }));

import { shortcutsStore } from './shortcuts';
import { flatNavItems } from '$lib/nav/nav-items';

function press(key: string, target: EventTarget = document.body, init: KeyboardEventInit = {}) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
}

const EXPECTED: Record<string, string> = {
  'g d': '/dashboard',
  'g l': '/dashboard/logs',
  'g t': '/dashboard/traces',
  'g m': '/dashboard/metrics',
  'g e': '/dashboard/errors',
  'g s': '/dashboard/sessions',
  'g w': '/dashboard/web-vitals',
  'g i': '/dashboard/incidents',
  'g a': '/dashboard/alerts',
  'g u': '/dashboard/uptime',
  'g r': '/dashboard/security',
  'g p': '/dashboard/projects',
};

describe('shortcutsStore', () => {
  beforeEach(() => {
    gotoMock.mockReset();
    shortcutsStore.install();
  });

  afterEach(() => {
    shortcutsStore.closeCommandPalette();
    shortcutsStore.setScope(null);
    shortcutsStore.unregisterScope('search');
    shortcutsStore.unregisterScope('traces');
    shortcutsStore.uninstall();
    document.body.innerHTML = '';
  });

  it('registers a g shortcut for every nav item that declares one', () => {
    const navCombos = get(shortcutsStore.shortcuts)
      .filter((s) => s.category === 'navigation')
      .map((s) => s.combo);
    for (const combo of Object.keys(EXPECTED)) {
      expect(navCombos).toContain(combo);
    }
    const declared = flatNavItems()
      .filter((i) => i.shortcut)
      .map((i) => i.shortcut);
    expect([...navCombos].sort()).toEqual([...declared].sort());
  });

  it('does not register shortcuts the palette would not show', () => {
    const palette = new Set(flatNavItems().map((i) => i.shortcut).filter(Boolean));
    const navGlobals = get(shortcutsStore.shortcuts).filter(
      (s) => s.scope === 'global' && s.category === 'navigation' && s.combo.startsWith('g ')
    );
    for (const s of navGlobals) {
      expect(palette.has(s.combo) || s.combo === 'g x').toBe(true);
    }
  });

  it('navigates on a g sequence', () => {
    press('g');
    press('l');
    expect(gotoMock).toHaveBeenCalledWith('/dashboard/logs');
  });

  it('navigates every spec sequence to its page', () => {
    for (const [combo, href] of Object.entries(EXPECTED)) {
      gotoMock.mockReset();
      const [a, b] = combo.split(' ');
      press(a);
      press(b);
      expect(gotoMock).toHaveBeenCalledWith(href);
    }
  });

  it('ignores g sequences while typing', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    press('g', input);
    press('l', input);
    expect(gotoMock).not.toHaveBeenCalled();
  });

  it('ignores g sequences while the command palette is open', () => {
    shortcutsStore.openCommandPalette();
    press('g');
    press('l');
    expect(gotoMock).not.toHaveBeenCalled();
  });

  it('uninstall removes global shortcuts', () => {
    expect(get(shortcutsStore.shortcuts).some((s) => s.id.startsWith('global:'))).toBe(true);
    shortcutsStore.uninstall();
    expect(get(shortcutsStore.shortcuts).some((s) => s.id.startsWith('global:'))).toBe(false);
  });

  it('keeps page single keys independent of g', () => {
    const rAction = vi.fn();
    const jAction = vi.fn();
    shortcutsStore.setScope('search');
    shortcutsStore.register([
      { id: 'search:r', combo: 'r', label: 'Refresh', scope: 'search', category: 'search', action: rAction },
      { id: 'search:j', combo: 'j', label: 'Next', scope: 'search', category: 'search', action: jAction },
    ]);

    press('g');
    press('l');
    expect(gotoMock).toHaveBeenCalledWith('/dashboard/logs');
    expect(rAction).not.toHaveBeenCalled();

    // g r is the security shortcut even while a page owns a bare r
    gotoMock.mockReset();
    press('g');
    press('r');
    expect(gotoMock).toHaveBeenCalledWith('/dashboard/security');
    expect(rAction).not.toHaveBeenCalled();

    press('r');
    expect(rAction).toHaveBeenCalledTimes(1);
    press('j');
    expect(jAction).toHaveBeenCalledTimes(1);
  });

  it('mod+/ goes to /dashboard/logs when no search input exists', () => {
    press('/', document.body, { ctrlKey: true });
    expect(gotoMock).toHaveBeenCalledWith('/dashboard/logs');
  });

  it('mod+/ focuses the search input when present', () => {
    const input = document.createElement('input');
    input.id = 'search';
    document.body.appendChild(input);
    press('/', document.body, { ctrlKey: true });
    expect(document.activeElement).toBe(input);
    expect(gotoMock).not.toHaveBeenCalled();
  });

  it('grouped only holds the shortcuts active right now', () => {
    shortcutsStore.register({
      id: 'traces:x',
      combo: 'x',
      label: 'Traces only',
      scope: 'traces',
      category: 'actions',
      action: () => {},
    });
    let ids = Object.values(get(shortcutsStore.grouped))
      .flat()
      .map((s) => s.id);
    expect(ids).not.toContain('traces:x');
    shortcutsStore.setScope('traces');
    ids = Object.values(get(shortcutsStore.grouped))
      .flat()
      .map((s) => s.id);
    expect(ids).toContain('traces:x');
  });
  describe('bare Enter and Space', () => {
    function setup() {
      const action = vi.fn();
      shortcutsStore.setScope('traces');
      shortcutsStore.register({ id: 'traces:enter', combo: 'enter', label: 'Peek', scope: 'traces', category: 'actions', action });
      return action;
    }
    function pressOn(el: Element, key = 'Enter') {
      document.body.appendChild(el);
      const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return ev;
    }

    it('runs the shortcut and cancels the default when the target is not a control', () => {
      const action = setup();
      const ev = pressOn(document.createElement('div'));
      expect(action).toHaveBeenCalledTimes(1);
      expect(ev.defaultPrevented).toBe(true);
    });

    it.each([
      ['button', () => document.createElement('button')],
      ['link', () => Object.assign(document.createElement('a'), { href: '/x' })],
      ['summary', () => document.createElement('summary')],
      ['tab', () => { const e = document.createElement('div'); e.setAttribute('role', 'tab'); return e; }],
      ['menu item', () => { const e = document.createElement('div'); e.setAttribute('role', 'menuitem'); return e; }],
      ['switch', () => { const e = document.createElement('div'); e.setAttribute('role', 'switch'); return e; }],
      ['select', () => document.createElement('select')],
      ['input', () => document.createElement('input')],
    ])('leaves Enter alone on a %s', (_name, make) => {
      const action = setup();
      const ev = pressOn(make());
      expect(action).not.toHaveBeenCalled();
      expect(ev.defaultPrevented).toBe(false);
    });

    it('leaves Enter alone on anything inside a dialog or a menu', () => {
      const action = setup();
      const dialog = document.createElement('div');
      dialog.setAttribute('role', 'dialog');
      const inner = document.createElement('div');
      dialog.appendChild(inner);
      document.body.appendChild(dialog);
      const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      inner.dispatchEvent(ev);
      expect(action).not.toHaveBeenCalled();
      expect(ev.defaultPrevented).toBe(false);
    });

    it('still runs a shortcut with a modifier on a button', () => {
      const action = vi.fn();
      shortcutsStore.setScope('traces');
      shortcutsStore.register({ id: 'traces:mod', combo: 'mod+enter', label: 'Go', scope: 'traces', category: 'actions', action });
      const button = document.createElement('button');
      document.body.appendChild(button);
      const ev = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
      button.dispatchEvent(ev);
      expect(action).toHaveBeenCalledTimes(1);
      expect(ev.defaultPrevented).toBe(true);
    });

    it('still runs a letter shortcut on a button', () => {
      const action = vi.fn();
      shortcutsStore.setScope('traces');
      shortcutsStore.register({ id: 'traces:j', combo: 'j', label: 'Next', scope: 'traces', category: 'navigation', action });
      const button = document.createElement('button');
      document.body.appendChild(button);
      button.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true }));
      expect(action).toHaveBeenCalledTimes(1);
    });
  });
  describe('when guard', () => {
    it('skips a shortcut whose guard says no and leaves the key alone', () => {
      const action = vi.fn();
      shortcutsStore.setScope('traces');
      shortcutsStore.register({
        id: 'traces:down', combo: 'arrowdown', label: 'Down', scope: 'traces', category: 'navigation',
        when: (e) => (e.target as Element).id === 'list', action,
      });
      const outside = document.createElement('div');
      const inside = document.createElement('div');
      inside.id = 'list';
      document.body.append(outside, inside);
      const miss = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
      outside.dispatchEvent(miss);
      expect(action).not.toHaveBeenCalled();
      expect(miss.defaultPrevented).toBe(false);
      const hit = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
      inside.dispatchEvent(hit);
      expect(action).toHaveBeenCalledTimes(1);
      expect(hit.defaultPrevented).toBe(true);
    });
  });
});
