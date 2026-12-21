import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const { updateCurrentUser, getAccount, toast } = vi.hoisted(() => ({
  updateCurrentUser: vi.fn(),
  getAccount: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/api/users', () => ({
  UsersAPI: class {
    updateCurrentUser = updateCurrentUser;
    getAccount = getAccount;
  },
}));
vi.mock('$lib/stores/toast', () => ({ toastStore: toast }));

import Page from './+page.svelte';
import { authStore } from '$lib/stores/auth';

describe('profile page', () => {
  beforeEach(() => {
    localStorage.clear();
    updateCurrentUser.mockReset();
    getAccount.mockReset();
    getAccount.mockResolvedValue({ hasPassword: true, ownedOrganizations: [] });
    toast.success.mockReset();
    toast.error.mockReset();
    authStore.setAuth({ id: 'u1', email: 'me@example.com', name: 'Me' } as never, 'tok');
  });

  it('prefills and saves a new name alone, without a password', async () => {
    updateCurrentUser.mockResolvedValue({ user: { id: 'u1', email: 'me@example.com', name: 'New Name' } });
    render(Page);
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Me');
    await fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'New Name' } });
    expect(screen.queryByLabelText('Current password')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(updateCurrentUser).toHaveBeenCalledWith({ name: 'New Name' }));
    expect(toast.success).toHaveBeenCalledWith('Profile updated');
  });

  it('a new email asks for the current password and sends it', async () => {
    updateCurrentUser.mockResolvedValue({ user: { id: 'u1', email: 'new@example.com', name: 'Me' } });
    render(Page);
    await fireEvent.input(screen.getByLabelText('Email'), { target: { value: 'new@example.com' } });
    const pw = await screen.findByLabelText('Current password');
    await fireEvent.input(pw, { target: { value: 'secret-pw' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(updateCurrentUser).toHaveBeenCalledWith({ email: 'new@example.com', currentPassword: 'secret-pw' })
    );
  });

  it('an SSO-only account cannot edit the email', async () => {
    getAccount.mockResolvedValue({ hasPassword: false, ownedOrganizations: [] });
    render(Page);
    await waitFor(() => expect((screen.getByLabelText('Email') as HTMLInputElement).disabled).toBe(true));
    expect(screen.getByText(/your email comes from your identity provider/)).toBeTruthy();
  });

  it('shows the Profile header scoped to you', () => {
    render(Page);
    expect(screen.getByRole('heading', { name: 'Profile', level: 1 })).toBeInTheDocument();
    expect(screen.getByText('Applies to: You')).toBeInTheDocument();
  });
});
