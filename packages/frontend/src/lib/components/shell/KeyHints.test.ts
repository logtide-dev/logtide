import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import { shortcutsStore, type Shortcut } from '$lib/stores/shortcuts';
import KeyHints from './KeyHints.svelte';

const item = (over: Partial<Shortcut>): Shortcut => ({
  id: `page:${over.combo}`, combo: 'j', label: 'x', scope: 'page', category: 'navigation', action: () => {}, ...over,
});

describe('KeyHints', () => {
  beforeEach(() => shortcutsStore.install());
  afterEach(() => {
    shortcutsStore.setSingleKeys(true);
    shortcutsStore.unregisterScope('page');
    shortcutsStore.uninstall();
  });

  it('lists the keys without a control, pairs the ones that share a hint, and skips the rest', async () => {
    shortcutsStore.register([
      item({ combo: 'j', hint: 'next, previous row' }),
      item({ combo: 'k', hint: 'next, previous row' }),
      item({ combo: 'r', hint: 'refresh', onControl: () => true }),
      item({ combo: 'x', hint: 'select', shown: () => false }),
    ]);
    render(KeyHints);
    const line = await screen.findByTestId('key-hints');
    expect(line.textContent?.replace(/\s+/g, ' ').trim()).toBe('JK next, previous row ? all shortcuts');
  });

  it('is gone without hints and while plain keys are off', async () => {
    render(KeyHints);
    await new Promise((r) => setTimeout(r, 200));
    expect(screen.queryByTestId('key-hints')).toBeNull();
    shortcutsStore.register(item({ hint: 'next' }));
    await screen.findByTestId('key-hints');
    shortcutsStore.setSingleKeys(false);
    await waitFor(() => expect(screen.queryByTestId('key-hints')).toBeNull());
    expect(document.documentElement.hasAttribute('data-single-keys-off')).toBe(true);
  });
});
