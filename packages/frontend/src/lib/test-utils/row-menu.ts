import { fireEvent, screen, waitFor } from '@testing-library/svelte';

/** Opens the "..." menu of a row and gives the words in it. */
export async function openRowMenu(name: string): Promise<string[]> {
  await fireEvent.keyDown(screen.getByRole('button', { name: `Actions for ${name}` }), { key: 'Enter' });
  return (await screen.findAllByRole('menuitem')).map((i) => i.textContent?.trim() ?? '');
}

export async function chooseRowAction(name: string, action: string): Promise<void> {
  await openRowMenu(name);
  await fireEvent.click(screen.getByRole('menuitem', { name: action }));
  await waitFor(() => {
    if (screen.queryByRole('menuitem')) throw new Error('the menu is still open');
  });
}
