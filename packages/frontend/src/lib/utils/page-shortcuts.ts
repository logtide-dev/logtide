import type { Attachment } from 'svelte/attachments';
import { shortcutsStore, type Shortcut } from '$lib/stores/shortcuts';
import { formatKey, getPlatform, openLayer } from '$lib/utils/keyboard';

/**
 * One key per job, the same on every page. Attach these to the control that already does the job,
 * so the shortcut exists, is enabled and is listed in the help exactly when the control is.
 *
 * Nothing that deletes or changes the state of a record has a single key: a slip must be harmless.
 */
export const PAGE_KEYS = {
  search: '/',
  refresh: 'r',
  create: 'c',
  time: 't',
  project: 'p',
  up: 'u',
  save: 'mod+s',
} as const;

let nextId = 0;
const uid = () => `page:${++nextId}`;

/** Rendered and not hidden by a parent. */
function isShown(el: Element): boolean {
  return el.isConnected && el.getClientRects().length > 0;
}

function isDisabled(el: Element): boolean {
  return el.matches(':disabled, [aria-disabled="true"]');
}

function isReachable(el: Element): boolean {
  const layer = openLayer();
  return layer === null || layer.contains(el);
}

function ariaCombo(combo: string): string {
  return combo
    .split('+')
    .map((k) => (k === 'mod' ? (getPlatform().isMac ? 'Meta' : 'Control') : k.length === 1 ? k.toUpperCase() : k))
    .join('+');
}

/** An icon button of a fixed size has no room for a key: it keeps it in the tooltip. */
const hasRoom = (node: HTMLElement) => !/(^|\s)(size-\d|w-\d)/.test(node.className);

/**
 * Shows the key on the control (the look is in app.css, under data-key). On a field it needs a
 * parent with `relative` that wraps just the field, and hides while there is text in it.
 */
function showKey(node: HTMLElement, combo: string, field: boolean): () => void {
  const at = field ? node.parentElement : node;
  if (!at || (field ? !at.classList.contains('relative') : !hasRoom(node))) return () => {};
  const name = field ? 'data-key-field' : 'data-key';
  at.setAttribute(name, formatKey(combo));
  if (combo.includes('+')) at.setAttribute('data-key-mod', '');
  return () => {
    at.removeAttribute(name);
    at.removeAttribute('data-key-mod');
  };
}

/** Presses the control with a key: a field takes the focus, anything else is clicked. */
export function shortcutKey(combo: string, label: string): Attachment<HTMLElement> {
  return (node) => {
    const id = uid();
    const field = node.matches('input, textarea');
    const hideKey = showKey(node, combo, field);
    shortcutsStore.register({
      id,
      combo,
      label,
      scope: 'page',
      category: field ? 'search' : 'actions',
      hint: label.toLowerCase(),
      onControl: () => node.hasAttribute('data-key') || node.parentElement?.hasAttribute('data-key-field') === true,
      shown: () => isShown(node),
      when: () => isShown(node) && !isDisabled(node) && isReachable(node),
      action: () => {
        node.focus();
        if (field) (node as HTMLInputElement).select();
        else node.click();
      },
    });
    node.setAttribute('aria-keyshortcuts', ariaCombo(combo));
    const title = node.getAttribute('title');
    const hint = `(${formatKey(combo)})`;
    if (!field && !title?.includes(hint)) node.setAttribute('title', `${title ?? label} ${hint}`);
    return () => {
      hideKey();
      shortcutsStore.unregister(id);
    };
  };
}

// ---------------------------------------------------------------------------
// Lists: J and K move, Enter opens, X selects
// ---------------------------------------------------------------------------

const ROW = '[data-list-row]';
const lists = new Set<HTMLElement>();

const rowsOf = (list: HTMLElement) => Array.from(list.querySelectorAll<HTMLElement>(ROW)).filter(isShown);
const focusedRow = () => document.activeElement?.closest<HTMLElement>(ROW) ?? null;

/** With several lists on a page: the one in use, else the first that has rows. */
function currentList(): HTMLElement | null {
  const row = focusedRow();
  const usable = [...lists]
    .filter((l) => isReachable(l) && rowsOf(l).length > 0)
    .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  return usable.find((l) => row && l.contains(row)) ?? usable[0] ?? null;
}

/**
 * Keys for a list whose rows carry `data-list-row`. The row itself takes the focus, so there is no
 * second notion of a selected row. Enter follows `data-list-open`, on the row or inside it, else the
 * first link of the row. It never guesses a button: that could be the one that deletes the row.
 */
export function keyboardList(): Attachment<HTMLElement> {
  return (list: HTMLElement) => {
    const move = (delta: 1 | -1) => {
      const rows = rowsOf(list);
      const at = rows.indexOf(focusedRow() as HTMLElement);
      const row = rows[at === -1 ? 0 : Math.min(rows.length - 1, Math.max(0, at + delta))];
      if (!row.hasAttribute('tabindex')) row.tabIndex = -1;
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'nearest' });
    };
    const opener = (row: HTMLElement) =>
      row.matches('[data-list-open]')
        ? row
        : (row.querySelector<HTMLElement>('[data-list-open]') ?? row.querySelector<HTMLElement>('a[href]'));
    const checkbox = (row: HTMLElement) => row.querySelector<HTMLElement>('[role="checkbox"]');
    const inUse = () => currentList() === list;
    /** A list with key handling of its own has already taken the event. */
    const free = (e: KeyboardEvent) => !e.defaultPrevented;
    /** Enter and X act on the row only while the row itself has the focus, not a control inside it. */
    const ownRow = () => {
      const row = focusedRow();
      return row !== null && row === document.activeElement && list.contains(row) ? row : null;
    };

    const keys: Omit<Shortcut, 'id' | 'scope'>[] = [
      { combo: 'j', label: 'Next row', hint: 'next, previous row', category: 'navigation', shown: inUse, when: (e) => free(e) && inUse(), action: () => move(1) },
      { combo: 'k', label: 'Previous row', hint: 'next, previous row', category: 'navigation', shown: inUse, when: (e) => free(e) && inUse(), action: () => move(-1) },
      // The arrows keep scrolling the page until a row has the focus.
      { combo: 'arrowdown', label: 'Next row', category: 'navigation', shown: () => false, when: (e) => free(e) && ownRow() !== null, action: () => move(1) },
      { combo: 'arrowup', label: 'Previous row', category: 'navigation', shown: () => false, when: (e) => free(e) && ownRow() !== null, action: () => move(-1) },
      {
        combo: 'enter',
        label: 'Open the focused row',
        hint: 'open',
        category: 'actions',
        shown: () => inUse() && rowsOf(list).some((r) => opener(r) !== null),
        when: () => {
          const row = ownRow();
          return row !== null && opener(row) !== null;
        },
        action: () => {
          const row = ownRow();
          if (row) opener(row)?.click();
        },
      },
      {
        combo: 'x',
        label: 'Select the focused row',
        hint: 'select',
        category: 'actions',
        shown: () => inUse() && rowsOf(list).some((r) => checkbox(r) !== null),
        when: () => {
          const row = ownRow();
          return row !== null && checkbox(row) !== null;
        },
        action: () => {
          const row = ownRow();
          if (row) checkbox(row)?.click();
        },
      },
    ];
    const items = keys.map((k): Shortcut => ({ ...k, id: uid(), scope: 'page' }));
    lists.add(list);
    shortcutsStore.register(items);
    return () => {
      lists.delete(list);
      shortcutsStore.unregister(items.map((i) => i.id));
    };
  };
}

// ---------------------------------------------------------------------------
// Tabs: 1 to 9
// ---------------------------------------------------------------------------

const tabLists = new Set<HTMLElement>();

/** Number keys for the first tab list of the page (or of the open dialog). */
export function keyboardTabs(): Attachment<HTMLElement> {
  return (list: HTMLElement) => {
    const tabs = () => Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]')).filter(isShown);
    const inUse = () => {
      const usable = [...tabLists]
        .filter((l) => isShown(l) && isReachable(l))
        .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
      return usable[0] === list;
    };
    const items = Array.from({ length: 9 }, (_, i): Shortcut => ({
      id: uid(),
      combo: String(i + 1),
      display: '1 to 9',
      label: 'Switch tab',
      hint: 'switch tab',
      scope: 'page',
      category: 'navigation',
      shown: () => i === 0 && inUse(),
      when: () => {
        const tab = tabs()[i];
        return tab !== undefined && !isDisabled(tab) && inUse();
      },
      action: () => {
        const tab = tabs()[i];
        tab?.focus();
        tab?.click();
      },
    }));
    tabLists.add(list);
    shortcutsStore.register(items);
    return () => {
      tabLists.delete(list);
      shortcutsStore.unregister(items.map((s) => s.id));
    };
  };
}
