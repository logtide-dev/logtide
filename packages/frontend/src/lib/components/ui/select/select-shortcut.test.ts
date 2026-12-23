import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import SelectField from './select-field.svelte';
import { shortcutsStore } from '$lib/stores/shortcuts';

describe('SelectField with a key', () => {
  beforeEach(() => {
    vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
    shortcutsStore.install();
  });
  afterEach(() => {
    shortcutsStore.uninstall();
    vi.restoreAllMocks();
  });

  it('opens with it and names it', async () => {
    render(SelectField, {
      'aria-label': 'Period', value: '30', options: [{ value: '30', label: 'Last 30 days' }],
      class: 'w-auto min-w-36', shortcut: { key: 't', label: 'Choose the period' },
    });
    const trigger = screen.getByRole('combobox', { name: 'Period' });
    await waitFor(() => expect(trigger).toHaveAttribute('aria-keyshortcuts', 'T'));
    expect(trigger).toHaveAttribute('data-key', 'T');
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true, cancelable: true }));
    expect(await screen.findByRole('option', { name: 'Last 30 days' })).toBeInTheDocument();
  });
});
