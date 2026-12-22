import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import { shortcutsStore } from '$lib/stores/shortcuts';
import { keyboardList, keyboardTabs, shortcutKey } from './page-shortcuts';

const cleanups: Array<() => void> = [];
const attach = (attachment: (node: HTMLElement) => unknown, node: Element) => {
  const off = attachment(node as HTMLElement);
  if (typeof off === 'function') cleanups.push(off as () => void);
};
const q = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  (document.activeElement ?? document.body).dispatchEvent(event);
  return event;
}

describe('page shortcuts', () => {
  beforeEach(() => {
    // jsdom has no layout: an element counts as rendered unless a parent is hidden.
    vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
      return (this.closest('[hidden]') ? [] : [{}]) as unknown as DOMRectList;
    });
    Element.prototype.scrollIntoView = vi.fn();
    shortcutsStore.install();
  });
  afterEach(() => {
    cleanups.splice(0).forEach((off) => off());
    shortcutsStore.setSingleKeys(true);
    shortcutsStore.setScope(null);
    shortcutsStore.unregisterScope('search');
    shortcutsStore.uninstall();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('clicks the control, focuses a field, and names the key on both', () => {
    document.body.innerHTML = '<button title="Reload">x</button><input />';
    const click = vi.fn();
    q('button').addEventListener('click', click);
    attach(shortcutKey('r', 'Refresh'), q('button'));
    attach(shortcutKey('/', 'Search'), q('input'));
    expect(press('r').defaultPrevented).toBe(true);
    expect(click).toHaveBeenCalledTimes(1);
    expect(q('button').title).toBe('Reload (R)');
    expect(q('button').getAttribute('aria-keyshortcuts')).toBe('R');
    press('/');
    expect(document.activeElement).toBe(q('input'));
    // Typing the letter in the field is only typing.
    press('r');
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('leaves the key alone while the control is disabled, hidden or gone', () => {
    document.body.innerHTML = '<div><button>x</button></div>';
    const click = vi.fn();
    const button = q<HTMLButtonElement>('button');
    button.addEventListener('click', click);
    attach(shortcutKey('c', 'New'), button);
    button.disabled = true;
    expect(press('c').defaultPrevented).toBe(false);
    button.disabled = false;
    q('div').hidden = true;
    expect(press('c').defaultPrevented).toBe(false);
    q('div').hidden = false;
    cleanups.splice(0).forEach((off) => off());
    expect(press('c').defaultPrevented).toBe(false);
    expect(click).not.toHaveBeenCalled();
  });

  it('an open dialog keeps the keys of the page behind it, not its own', () => {
    document.body.innerHTML = '<button id="page">x</button><div role="dialog" data-state="open"><button id="in">y</button></div>';
    const page = vi.fn();
    const inside = vi.fn();
    q('#page').addEventListener('click', page);
    q('#in').addEventListener('click', inside);
    attach(shortcutKey('mod+s', 'Save'), q('#page'));
    attach(shortcutKey('mod+s', 'Save'), q('#in'));
    attach(shortcutKey('r', 'Refresh'), q('#page'));
    press('s', { ctrlKey: true });
    press('r');
    expect(page).not.toHaveBeenCalled();
    expect(inside).toHaveBeenCalledTimes(1);
  });

  it('the scope of the page wins over a control with the same key', () => {
    document.body.innerHTML = '<button>x</button>';
    const click = vi.fn();
    const own = vi.fn();
    q('button').addEventListener('click', click);
    attach(shortcutKey('r', 'Refresh'), q('button'));
    shortcutsStore.setScope('search');
    shortcutsStore.register({ id: 'search:r', combo: 'r', label: 'r', scope: 'search', category: 'actions', action: own });
    press('r');
    expect(own).toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  it('single keys can be turned off; the ones with a modifier stay', () => {
    document.body.innerHTML = '<button>x</button>';
    const click = vi.fn();
    q('button').addEventListener('click', click);
    attach(shortcutKey('r', 'Refresh'), q('button'));
    attach(shortcutKey('mod+s', 'Save'), q('button'));
    shortcutsStore.setSingleKeys(false);
    press('r');
    press('g');
    expect(get(shortcutsStore).pendingKey).toBeNull();
    expect(click).not.toHaveBeenCalled();
    press('s', { ctrlKey: true });
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('J and K move the focus through the rows, Enter opens and X selects', () => {
    document.body.innerHTML =
      '<div id="l"><div data-list-row data-list-open id="a"></div><div data-list-row id="b"><a href="#x">b</a><button role="checkbox"></button></div></div>';
    const opened: string[] = [];
    document.querySelectorAll('[id], a, button').forEach((el) =>
      el.addEventListener('click', (e) => e.target === el && opened.push(el.id || el.tagName)),
    );
    attach(keyboardList(), q('#l'));
    expect(press('Enter').defaultPrevented).toBe(false);
    expect(press('ArrowDown').defaultPrevented).toBe(false);
    press('j');
    expect(document.activeElement).toBe(q('#a'));
    press('Enter');
    press('ArrowDown');
    press('j');
    expect(document.activeElement).toBe(q('#b'));
    press('Enter');
    press('x');
    press('k');
    expect(document.activeElement).toBe(q('#a'));
    expect(opened).toEqual(['a', 'A', 'BUTTON']);
  });

  it('Enter never presses a button that is not marked as the way to open the row', () => {
    document.body.innerHTML = '<ul id="l"><li data-list-row id="a"><b>a</b><button>Delete</button><a href="#routing">Edit routing</a></li></ul>';
    const click = vi.fn();
    q('button').addEventListener('click', click);
    attach(keyboardList(), q('#l'));
    press('j');
    expect(press('Enter').defaultPrevented).toBe(false);
    expect(click).not.toHaveBeenCalled();
  });

  it('with two lists the keys stay in the one in use', () => {
    document.body.innerHTML = '<ul id="one"><li data-list-row id="a"></li></ul><ul id="two"><li data-list-row id="b" tabindex="0"></li><li data-list-row id="c"></li></ul>';
    attach(keyboardList(), q('#two'));
    attach(keyboardList(), q('#one'));
    press('j');
    expect(document.activeElement).toBe(q('#a'));
    q('#b').focus();
    press('j');
    expect(document.activeElement).toBe(q('#c'));
  });

  it('a menu opened from a row changes nothing of what the page shows', async () => {
    const settle = () => new Promise((r) => setTimeout(r, 20));
    document.body.innerHTML =
      '<div id="t"><button role="tab">1</button></div><ul id="one"><li data-list-row></li></ul>' +
      '<ul id="two"><li data-list-row data-list-open><button id="more">...</button></li></ul>';
    const one = vi.fn();
    const two = vi.fn();
    attach(keyboardTabs(), q('#t'));
    attach(keyboardList(one), q('#one'));
    attach(keyboardList(two), q('#two'));
    q('#more').focus();
    await settle();
    expect(two).toHaveBeenLastCalledWith({ rows: true, used: true, move: true, open: true, select: false });
    expect(one).toHaveBeenLastCalledWith({ rows: true, used: true, move: false, open: false, select: false });
    const calls = [one.mock.calls.length, two.mock.calls.length];
    document.body.insertAdjacentHTML('beforeend', '<div role="menu" data-state="open"><button id="item">a</button></div>');
    q('#item').focus();
    q('#two').append(document.createElement('li'));
    await settle();
    expect([one.mock.calls.length, two.mock.calls.length]).toEqual(calls);
    expect(q('#t button').getAttribute('data-key')).toBe('1');
    // The keys themselves are the menu's.
    expect(press('j').defaultPrevented).toBe(false);
  });

  it('opens a select, and takes its marks away with the key', () => {
    document.body.innerHTML = '<button role="combobox" title="Period">x</button>';
    const keydown = vi.fn();
    q('button').addEventListener('keydown', (e) => keydown(e.key));
    const off = shortcutKey('t', 'Choose the period')(q('button')) as () => void;
    press('t');
    expect(keydown).toHaveBeenLastCalledWith('ArrowDown');
    off();
    expect([q('button').title, q('button').hasAttribute('aria-keyshortcuts')]).toEqual(['Period', false]);
  });

  it('numbers follow tabs that are links, but not the one of this page', () => {
    document.body.innerHTML = '<ul id="t"><a data-tab aria-current="page" href="#a">a</a><a data-tab href="#b">b</a></ul>';
    const click = vi.fn((e: Event) => e.preventDefault());
    q('#t').addEventListener('click', click);
    attach(keyboardTabs(), q('#t'));
    press('1');
    expect(click).not.toHaveBeenCalled();
    press('2');
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('numbers switch tabs, up to the ones there are', () => {
    document.body.innerHTML = '<div id="t"><button role="tab">1</button><button role="tab">2</button></div>';
    const click = vi.fn();
    document.querySelectorAll('button')[1].addEventListener('click', click);
    attach(keyboardTabs(), q('#t'));
    press('2');
    expect(click).toHaveBeenCalledTimes(1);
    expect(press('3').defaultPrevented).toBe(false);
  });
});
