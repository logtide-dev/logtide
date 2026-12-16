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

/** Lists and tabs whose keys depend on the others on the page look again when one of them changes. */
const watchers = new Set<() => void>();
let scheduled = false;
function lookAgain() {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => {
    scheduled = false;
    for (const look of watchers) look();
  });
}

/** Runs `look` now and whenever the rows or tabs of `node`, or another list of the page, change. */
function watch(node: HTMLElement, look: () => void): () => void {
  const observer = new MutationObserver(lookAgain);
  observer.observe(node, { childList: true, subtree: true });
  node.addEventListener('focusin', lookAgain);
  watchers.add(look);
  lookAgain();
  return () => {
    observer.disconnect();
    node.removeEventListener('focusin', lookAgain);
    watchers.delete(look);
    lookAgain();
  };
}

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

/**
 * Presses the control with a key: a field takes the focus, anything else is clicked. `visible`
 * false leaves the key to the tooltip, for a control with no room for it.
 */
export function shortcutKey(combo: string, label: string, visible = true): Attachment<HTMLElement> {
  return (node) => {
    const id = uid();
    const field = node.matches('input, textarea');
    const hideKey = visible ? showKey(node, combo, field) : () => {};
    shortcutsStore.register({
      id,
      combo,
      label,
      scope: 'page',
      category: field ? 'search' : 'actions',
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

/** What the keys can do in a list right now; all false while another list of the page has them. */
export interface ListAbilities {
  move: boolean;
  open: boolean;
  select: boolean;
}

/**
 * Keys for a list whose rows carry `data-list-row`. The row itself takes the focus, so there is no
 * second notion of a selected row. Enter follows `data-list-open`, on the row or inside it, else a
 * link in its first two cells. It never guesses a button: that could be the one that deletes the row.
 */
export function keyboardList(onChange?: (can: ListAbilities) => void): (list: HTMLElement) => () => void {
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
        : (row.querySelector<HTMLElement>('[data-list-open]') ??
          // The name of the row: a link further right leads somewhere else.
          [...row.children].slice(0, 2).map((cell) => (cell.matches('a[href]') ? (cell as HTMLElement) : cell.querySelector<HTMLElement>('a[href]'))).find(Boolean) ??
          null);
    const checkbox = (row: HTMLElement) => row.querySelector<HTMLElement>('[role="checkbox"]');
    const inUse = () => currentList() === list;
    /** A list with key handling of its own has already taken the event. */
    const free = (e: KeyboardEvent) => !e.defaultPrevented;
    /** Enter and X act on the row only while the row itself has the focus, not a control inside it. */
    const ownRow = () => {
      const row = focusedRow();
      return row !== null && row === document.activeElement && list.contains(row) ? row : null;
    };

    const canOpen = () => inUse() && rowsOf(list).some((r) => opener(r) !== null);
    const canSelect = () => inUse() && rowsOf(list).some((r) => checkbox(r) !== null);

    const keys: Omit<Shortcut, 'id' | 'scope'>[] = [
      { combo: 'j', label: 'Next row', category: 'navigation', shown: inUse, when: (e) => free(e) && inUse(), action: () => move(1) },
      { combo: 'k', label: 'Previous row', category: 'navigation', shown: inUse, when: (e) => free(e) && inUse(), action: () => move(-1) },
      // The arrows keep scrolling the page until a row has the focus.
      { combo: 'arrowdown', label: 'Next row', category: 'navigation', shown: () => false, when: (e) => free(e) && ownRow() !== null, action: () => move(1) },
      { combo: 'arrowup', label: 'Previous row', category: 'navigation', shown: () => false, when: (e) => free(e) && ownRow() !== null, action: () => move(-1) },
      {
        combo: 'enter',
        label: 'Open the focused row',
        category: 'actions',
        shown: canOpen,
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
        category: 'actions',
        shown: canSelect,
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
    let last = '';
    const unwatch = watch(list, () => {
      const can = { move: inUse(), open: canOpen(), select: canSelect() };
      if (JSON.stringify(can) === last) return;
      last = JSON.stringify(can);
      onChange?.(can);
    });
    return () => {
      unwatch();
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
    const unwatch = watch(list, () => {
      const on = inUse();
      tabs().forEach((tab, i) => {
        if (on && i < 9) tab.setAttribute('data-key', String(i + 1));
        else tab.removeAttribute('data-key');
      });
    });
    return () => {
      unwatch();
      tabLists.delete(list);
      shortcutsStore.unregister(items.map((s) => s.id));
    };
  };
}
