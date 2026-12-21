import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const { updateCurrentUser, deleteCurrentUser, getAccount, goto, toast, getProviders, logout, setCurrentOrganization } = vi.hoisted(() => ({
  getProviders: vi.fn(),
  logout: vi.fn(),
  getAccount: vi.fn(),
  setCurrentOrganization: vi.fn(),
  updateCurrentUser: vi.fn(),
  deleteCurrentUser: vi.fn(),
  goto: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$lib/api/users', () => ({
  UsersAPI: class {
    updateCurrentUser = updateCurrentUser;
    deleteCurrentUser = deleteCurrentUser;
    getAccount = getAccount;
  },
}));
vi.mock('$lib/stores/organization', () => ({ organizationStore: { setCurrentOrganization } }));
vi.mock('$lib/stores/toast', () => ({ toastStore: toast }));
vi.mock('$lib/api/auth', () => ({ authAPI: { getProviders, logout } }));

import Page from './+page.svelte';
import { authStore } from '$lib/stores/auth';

describe('security page', () => {
  beforeEach(() => {
    localStorage.clear();
    updateCurrentUser.mockReset();
    deleteCurrentUser.mockReset();
    goto.mockReset();
    toast.success.mockReset();
    toast.error.mockReset();
    getProviders.mockReset();
    getAccount.mockReset();
    logout.mockReset();
    setCurrentOrganization.mockReset();
    getAccount.mockResolvedValue({ hasPassword: true, ownedOrganizations: [] });
    getProviders.mockResolvedValue({ providers: [{ type: 'local' }, { type: 'oidc' }] });
    authStore.setAuth({ id: 'u1', email: 'me@example.com', name: 'Me' } as never, 'tok');
  });

  it('hides the password form when email and password sign-in is off', async () => {
    getProviders.mockResolvedValue({ providers: [{ type: 'oidc' }] });
    render(Page);
    await waitFor(() => expect(screen.getByText(/Email and password sign-in is turned off/)).toBeTruthy());
    expect(screen.queryByLabelText('Current password')).toBeNull();
  });

  it('keeps the password form when the provider list cannot be loaded', async () => {
    getProviders.mockRejectedValue(new Error('offline'));
    render(Page);
    await waitFor(() => expect(getProviders).toHaveBeenCalled());
    expect(screen.getByLabelText('Current password')).toBeTruthy();
  });

  it('describes the 12 character rule, not the old 8', () => {
    render(Page);
    expect(screen.getByText('Use at least 12 characters, and nothing built from your name or email.')).toBeTruthy();
    expect(screen.queryByText(/at least 8 characters/i)).toBeNull();
  });

  it('password mismatch toasts and does not call the API', async () => {
    render(Page);
    await fireEvent.input(screen.getByLabelText('Current password'), { target: { value: 'oldpassword' } });
    await fireEvent.input(screen.getByLabelText('New password'), { target: { value: 'newpassword1' } });
    await fireEvent.input(screen.getByLabelText('Confirm new password'), { target: { value: 'different1' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
    expect(toast.error).toHaveBeenCalledWith('Passwords do not match');
    expect(updateCurrentUser).not.toHaveBeenCalled();
  });

  it('changes the password with current and new only', async () => {
    updateCurrentUser.mockResolvedValue({ user: {} });
    render(Page);
    await fireEvent.input(screen.getByLabelText('Current password'), { target: { value: 'oldpassword' } });
    await fireEvent.input(screen.getByLabelText('New password'), { target: { value: 'tidal-Orbit-Granite-57' } });
    await waitFor(() => expect(screen.getByText('Strong')).toBeTruthy());
    await fireEvent.input(screen.getByLabelText('Confirm new password'), { target: { value: 'tidal-Orbit-Granite-57' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Password changed'));
    expect(updateCurrentUser).toHaveBeenCalledWith({ currentPassword: 'oldpassword', newPassword: 'tidal-Orbit-Granite-57' });
  });

  it('a weak new password does not call the API', async () => {
    render(Page);
    await fireEvent.input(screen.getByLabelText('Current password'), { target: { value: 'oldpassword' } });
    await fireEvent.input(screen.getByLabelText('New password'), { target: { value: '123456789012' } });
    await waitFor(() => expect(screen.getByText(/^(Weak|Fair)$/)).toBeTruthy());
    await fireEvent.input(screen.getByLabelText('Confirm new password'), { target: { value: '123456789012' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Choose a stronger password'));
    expect(updateCurrentUser).not.toHaveBeenCalled();
  });

  async function openDeleteDialog() {
    const btn = screen.getByRole('button', { name: 'Delete account' });
    await waitFor(() => expect(btn).not.toBeDisabled());
    await fireEvent.click(btn);
    const dialog = await screen.findByRole('alertdialog');
    const confirm = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Delete account'
    ) as HTMLButtonElement;
    return { dialog, confirm };
  }

  it('delete stays off until the owned organizations are known', async () => {
    getAccount.mockReturnValue(new Promise(() => {}));
    render(Page);
    expect(screen.getByRole('button', { name: 'Delete account' })).toBeDisabled();
  });

  it('asks the password and the typed email before calling deleteCurrentUser', async () => {
    deleteCurrentUser.mockResolvedValue(undefined);
    render(Page);
    const { dialog, confirm } = await openDeleteDialog();
    expect(confirm.disabled).toBe(true);

    const emailInput = dialog.querySelector('input[autocomplete="off"]') as HTMLInputElement;
    await fireEvent.input(emailInput, { target: { value: 'me@example.com' } });
    // The email alone is not enough for an account with a password.
    expect(confirm.disabled).toBe(true);
    await fireEvent.input(screen.getByLabelText('Your password'), { target: { value: 'secret-pw' } });
    expect(confirm.disabled).toBe(false);
    await fireEvent.click(confirm);

    await waitFor(() => expect(deleteCurrentUser).toHaveBeenCalledWith({ password: 'secret-pw' }));
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/login'));
    expect(toast.success).toHaveBeenCalledWith('Account deleted');
  });

  it('typing something other than the email keeps the delete off', async () => {
    render(Page);
    const { dialog, confirm } = await openDeleteDialog();
    await fireEvent.input(screen.getByLabelText('Your password'), { target: { value: 'secret-pw' } });
    const emailInput = dialog.querySelector('input[autocomplete="off"]') as HTMLInputElement;
    await fireEvent.input(emailInput, { target: { value: 'x' } });
    expect(confirm.disabled).toBe(true);
  });

  it('an SSO-only account confirms with the typed email, no password', async () => {
    getAccount.mockResolvedValue({ hasPassword: false, ownedOrganizations: [] });
    deleteCurrentUser.mockResolvedValue(undefined);
    render(Page);
    await waitFor(() => expect(screen.getByText(/signs in with single sign-on/)).toBeTruthy());
    const { dialog, confirm } = await openDeleteDialog();
    expect(screen.queryByLabelText('Your password')).toBeNull();
    const emailInput = dialog.querySelector('input[autocomplete="off"]') as HTMLInputElement;
    await fireEvent.input(emailInput, { target: { value: ' me@example.com ' } });
    expect(confirm.disabled).toBe(false);
    await fireEvent.click(confirm);
    // the typed text is sent (trimmed), not the address from the session
    await waitFor(() => expect(deleteCurrentUser).toHaveBeenCalledWith({ confirmEmail: 'me@example.com' }));
  });

  it('an SSO-only account with an old sign-in is asked to sign in again', async () => {
    getAccount.mockResolvedValue({ hasPassword: false, ownedOrganizations: [] });
    deleteCurrentUser.mockRejectedValue(
      Object.assign(new Error('Sign in again to delete your account'), { code: 'RECENT_SIGN_IN_REQUIRED' })
    );
    logout.mockResolvedValue(undefined);
    render(Page);
    await waitFor(() => expect(screen.getByText(/signs in with single sign-on/)).toBeTruthy());
    const { dialog, confirm } = await openDeleteDialog();
    const emailInput = dialog.querySelector('input[autocomplete="off"]') as HTMLInputElement;
    await fireEvent.input(emailInput, { target: { value: 'me@example.com' } });
    await fireEvent.click(confirm);

    await waitFor(() => expect(screen.getByText(/Sign in again to delete your account/)).toBeTruthy());
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    await waitFor(() =>
      expect(goto).toHaveBeenCalledWith(`/login?redirect=${encodeURIComponent('/dashboard/settings/account/security')}`)
    );
    expect(logout).toHaveBeenCalledWith('tok');
  });

  it('lists the owned organizations and blocks the delete while one has other members', async () => {
    getAccount.mockResolvedValue({
      hasPassword: true,
      ownedOrganizations: [
        { id: 'o1', name: 'Acme', slug: 'acme', memberCount: 3, otherMemberCount: 2 },
        { id: 'o2', name: 'Solo', slug: 'solo', memberCount: 1, otherMemberCount: 0 },
      ],
    });
    render(Page);
    await waitFor(() => expect(screen.getByText('Acme')).toBeTruthy());
    expect(screen.getByText('(3 members)')).toBeTruthy();
    expect(screen.getByText('(1 member)')).toBeTruthy();
    expect(screen.getByText('Deleted with your account')).toBeTruthy();
    expect(screen.getByText(/Transfer ownership to one of\s+them/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete account' })).toBeDisabled();

    await fireEvent.click(screen.getByRole('button', { name: 'Transfer ownership' }));
    expect(setCurrentOrganization).toHaveBeenCalledWith('o1');
    expect(goto).toHaveBeenCalledWith('/dashboard/settings/members');
  });

  it('owned organizations without other members are named in the dialog', async () => {
    getAccount.mockResolvedValue({
      hasPassword: true,
      ownedOrganizations: [{ id: 'o2', name: 'Solo', slug: 'solo', memberCount: 1, otherMemberCount: 0 }],
    });
    render(Page);
    await waitFor(() => expect(screen.getByText('Solo')).toBeTruthy());
    const { dialog } = await openDeleteDialog();
    expect(dialog.textContent).toMatch(/deletes your profile and Solo with their projects and logs/);
  });

  it('a refused delete reloads the organizations', async () => {
    deleteCurrentUser.mockRejectedValue(new Error('Transfer ownership of Acme before deleting your account'));
    render(Page);
    const { dialog, confirm } = await openDeleteDialog();
    await fireEvent.input(screen.getByLabelText('Your password'), { target: { value: 'secret-pw' } });
    const emailInput = dialog.querySelector('input[autocomplete="off"]') as HTMLInputElement;
    await fireEvent.input(emailInput, { target: { value: 'me@example.com' } });
    await fireEvent.click(confirm);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Transfer ownership of Acme before deleting your account'));
    await waitFor(() => expect(getAccount).toHaveBeenCalledTimes(2));
  });
});
