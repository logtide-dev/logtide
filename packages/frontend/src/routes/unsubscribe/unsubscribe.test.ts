import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';

const { unsubscribe } = vi.hoisted(() => ({ unsubscribe: vi.fn() }));

vi.mock('$lib/api/digests', () => ({
  digestsAPI: { unsubscribe },
}));

import UnsubscribePage from './+page.svelte';
// Same module the alias resolves $app/state to, typed loosely for tests.
import { page } from '../../test-stubs/app-state';

describe('/unsubscribe page', () => {
  beforeEach(() => {
    unsubscribe.mockReset();
  });

  it('does not unsubscribe when the page opens, only on the button', async () => {
    page.url = new URL('http://localhost/unsubscribe?token=tok1');
    unsubscribe.mockResolvedValue({ success: true, email: 'g***@example.com' });
    render(UnsubscribePage);
    const button = await screen.findByRole('button', { name: 'Unsubscribe' });
    expect(unsubscribe).not.toHaveBeenCalled();

    await fireEvent.click(button);
    await waitFor(() => expect(screen.getByText('You are unsubscribed')).toBeTruthy());
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledWith('tok1');
    expect(screen.getByText(/g\*\*\*@example\.com will no longer receive/)).toBeTruthy();
  });

  it('shows the error for an invalid token', async () => {
    page.url = new URL('http://localhost/unsubscribe?token=bad');
    unsubscribe.mockRejectedValue(new Error('Invalid or expired unsubscribe link'));
    render(UnsubscribePage);
    await fireEvent.click(await screen.findByRole('button', { name: 'Unsubscribe' }));
    await waitFor(() => expect(screen.getByText('Something went wrong')).toBeTruthy());
    expect(screen.getByText('Invalid or expired unsubscribe link')).toBeTruthy();
  });

  it('reports a missing token without a button', async () => {
    page.url = new URL('http://localhost/unsubscribe');
    render(UnsubscribePage);
    await waitFor(() => expect(screen.getByText('This unsubscribe link is missing its token.')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Unsubscribe' })).toBeNull();
    expect(unsubscribe).not.toHaveBeenCalled();
  });
});
