import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor } from '@testing-library/svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import ListKeys from './ListKeys.svelte';
import { shortcutsStore } from '$lib/stores/shortcuts';

const text = (el: Element) => el.querySelector('[data-testid="list-keys"]')?.textContent?.replace(/\s+/g, ' ').trim();

function list(html: string) {
  const el = document.createElement('div');
  el.innerHTML = html;
  document.body.appendChild(el);
  return el;
}

describe('ListKeys', () => {
  beforeEach(() => {
    vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    shortcutsStore.setSingleKeys(true);
  });

  it('names only what the rows can do, and follows rows that arrive later', async () => {
    const el = list('');
    const { container } = render(ListKeys, { list: el });
    await new Promise((r) => setTimeout(r, 20));
    expect(text(container)).toBe('');
    el.innerHTML = '<div data-list-row><span>a</span></div>';
    await waitFor(() => expect(text(container)).toBe('JK move'));
    el.innerHTML = '<div data-list-row data-list-open><button role="checkbox"></button></div>';
    await waitFor(() => expect(text(container)).toBe('JK moveEnter openX select'));
    shortcutsStore.setSingleKeys(false);
    await waitFor(() => expect(text(container)).toBeUndefined());
  });

  it('takes no room when there is nothing to say, but keeps it while the rows load', async () => {
    const el = list('<p>no rows</p>');
    const { container, rerender } = render(ListKeys, { list: el, loading: true });
    await new Promise((r) => setTimeout(r, 120));
    expect(text(container)).toBe('');
    await rerender({ list: el, loading: false });
    await waitFor(() => expect(text(container)).toBeUndefined());
  });

  it('shows on one list at a time', async () => {
    const row = '<div data-list-row tabindex="0">a</div>';
    const one = list(row);
    const two = list(row);
    const a = render(ListKeys, { list: one });
    const b = render(ListKeys, { list: two });
    await waitFor(() => expect(text(a.container.firstElementChild!.parentElement!)).toBe('JK move'));
    expect(b.container.querySelectorAll('kbd')).toHaveLength(0);
    // No empty line above a list that shows no keys.
    await waitFor(() => expect(text(b.container)).toBeUndefined());
    two.querySelector<HTMLElement>('[data-list-row]')!.focus();
    await waitFor(() => expect(b.container.querySelectorAll('kbd')).toHaveLength(2));
    // Nothing moves when the keys pass: the new ones take no room, the old line stays.
    expect(b.container.querySelector('[data-testid="list-keys"]')).toHaveClass('h-0');
    expect(a.container.querySelectorAll('kbd')).toHaveLength(0);
    expect(text(a.container)).toBe('');
  });
});
