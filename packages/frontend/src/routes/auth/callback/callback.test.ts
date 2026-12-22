import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor, fireEvent } from '@testing-library/svelte';

const { getMe, fetchOrganizations, goto } = vi.hoisted(() => ({
  getMe: vi.fn(),
  fetchOrganizations: vi.fn(),
  goto: vi.fn(),
}));

vi.mock('$lib/api/auth', () => ({ authAPI: { getMe } }));
vi.mock('$lib/stores/organization', () => ({ organizationStore: { fetchOrganizations } }));
vi.mock('$app/navigation', () => ({ goto }));

import CallbackPage from './+page.svelte';
import { page } from '../../../test-stubs/app-state';
import { authStore } from '$lib/stores/auth';

describe('/auth/callback page', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    authStore.clearAuth();
    getMe.mockReset();
    fetchOrganizations.mockReset();
    goto.mockReset();
    getMe.mockResolvedValue({ user: { id: 'u1', email: 'a@b.c', name: 'A' } });
    // As the login page does before it leaves for the provider.
    sessionStorage.setItem('logtide.signInStart', JSON.stringify({ state: null, at: Date.now() }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('removes the token from the url before any await (FRONTEND-BUGS #5)', async () => {
    page.url = new URL('http://localhost/auth/callback?token=secret-token&expires=1');
    const order: string[] = [];
    const replace = vi.spyOn(history, 'replaceState').mockImplementation(() => {
      order.push('replace');
    });
    getMe.mockImplementation(async () => {
      order.push('getMe');
      return { user: { id: 'u1', email: 'a@b.c', name: 'A' } };
    });
    fetchOrganizations.mockResolvedValue([{ id: 'o1' }]);
    render(CallbackPage);
    await waitFor(() => expect(goto).toHaveBeenCalled());
    expect(replace).toHaveBeenCalledWith(null, '', '/auth/callback');
    expect(order[0]).toBe('replace');
    expect(order.indexOf('replace')).toBeLessThan(order.indexOf('getMe'));
    expect(getMe).toHaveBeenCalledWith('secret-token');
  });

  it('goes to /onboarding with zero organizations', async () => {
    page.url = new URL('http://localhost/auth/callback?token=t');
    fetchOrganizations.mockResolvedValue([]);
    render(CallbackPage);
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/onboarding'));
  });

  it('goes to /dashboard when the user has organizations', async () => {
    page.url = new URL('http://localhost/auth/callback?token=t');
    fetchOrganizations.mockResolvedValue([{ id: 'o1' }]);
    render(CallbackPage);
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/dashboard'));
  });

  it('goes back to the invitation the sign-in started from', async () => {
    sessionStorage.setItem('logtide.postAuthRedirect', '/invite/tok-1');
    page.url = new URL('http://localhost/auth/callback?token=t&new_user=true');
    fetchOrganizations.mockResolvedValue([]);
    render(CallbackPage);
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/invite/tok-1'));
    expect(goto).not.toHaveBeenCalledWith('/onboarding');
    expect(sessionStorage.getItem('logtide.postAuthRedirect')).toBeNull();
  });

  it('ignores a stored destination that leaves the app', async () => {
    sessionStorage.setItem('logtide.postAuthRedirect', '//evil.com');
    page.url = new URL('http://localhost/auth/callback?token=t');
    fetchOrganizations.mockResolvedValue([{ id: 'o1' }]);
    render(CallbackPage);
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/dashboard'));
  });

  describe('a sign-in this browser did not start', () => {
    const signedIn = () => localStorage.getItem('logtide_auth');

    it('asks before signing in, and says as whom', async () => {
      sessionStorage.clear();
      page.url = new URL('http://localhost/auth/callback?token=t');
      fetchOrganizations.mockResolvedValue([{ id: 'o1' }]);
      const view = render(CallbackPage);
      await waitFor(() => expect(view.getByRole('button', { name: 'Continue' })).toBeTruthy());
      expect(view.getByText('a@b.c')).toBeTruthy();
      expect(signedIn()).toBeNull();
      expect(goto).not.toHaveBeenCalled();

      await fireEvent.click(view.getByRole('button', { name: 'Continue' }));
      await waitFor(() => expect(goto).toHaveBeenCalledWith('/dashboard'));
    });

    it('asks too when the answer is of another sign-in than the one started here', async () => {
      sessionStorage.setItem('logtide.signInStart', JSON.stringify({ state: 'mine', at: Date.now() }));
      page.url = new URL('http://localhost/auth/callback?token=t&state=theirs');
      const view = render(CallbackPage);
      await waitFor(() => expect(view.getByRole('button', { name: 'Continue' })).toBeTruthy());
      expect(goto).not.toHaveBeenCalled();
    });

    it('asks when the start is long past', async () => {
      sessionStorage.setItem('logtide.signInStart', JSON.stringify({ state: null, at: Date.now() - 3_600_000 }));
      page.url = new URL('http://localhost/auth/callback?token=t');
      const view = render(CallbackPage);
      await waitFor(() => expect(view.getByRole('button', { name: 'Continue' })).toBeTruthy());
    });

    it('signs in at once when the answer matches the start', async () => {
      sessionStorage.setItem('logtide.signInStart', JSON.stringify({ state: 'mine', at: Date.now() }));
      page.url = new URL('http://localhost/auth/callback?token=t&state=mine');
      fetchOrganizations.mockResolvedValue([{ id: 'o1' }]);
      render(CallbackPage);
      await waitFor(() => expect(goto).toHaveBeenCalledWith('/dashboard'));
    });
  });
});
