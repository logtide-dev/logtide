import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';
import Harness from './menu-dialog-harness.test.svelte';

// Without a layout nothing counts as visible, and the menu would focus nothing at all.
beforeEach(() => void vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList));
afterEach(() => vi.restoreAllMocks());

const later = () => new Promise((r) => setTimeout(r, 60));
async function choose(name: string) {
  render(Harness);
  const trigger = screen.getByRole('button', { name: 'More' });
  trigger.focus();
  await fireEvent.keyDown(trigger, { key: 'Enter' });
  await fireEvent.click(await screen.findByRole('menuitem', { name }));
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  await later();
  return trigger;
}

describe('DropdownMenu', () => {
  it('leaves the focus to the dialog its entry opened, so the first click in a field counts', async () => {
    await choose('Import');
    const dialog = screen.getByRole('dialog');
    expect(dialog.contains(document.activeElement)).toBe(true);
    const field = screen.getByLabelText('Text');
    field.focus();
    expect(document.activeElement).toBe(field);
  });

  it('gives the focus back to its button otherwise', async () => {
    const trigger = await choose('Nothing');
    expect(document.activeElement).toBe(trigger);
  });
});
