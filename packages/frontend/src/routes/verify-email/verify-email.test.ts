import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';

const { verifyEmail, getState, resendVerification } = vi.hoisted(() => ({
  verifyEmail: vi.fn(),
  getState: vi.fn(),
  resendVerification: vi.fn(),
}));

vi.mock('$lib/api/auth', () => ({
  authAPI: { verifyEmail, resendVerification },
}));

vi.mock('$lib/api/onboarding', () => ({
  OnboardingAPI: class {
    getState = getState;
  },
}));

import VerifyEmailPage from './+page.svelte';
// Same module the alias resolves $app/state to, typed loosely for tests.
import { page } from '../../test-stubs/app-state';
import { authStore } from '$lib/stores/auth';

async function confirm() {
  await fireEvent.click(await screen.findByRole('button', { name: 'Verify email' }));
}

describe('/verify-email page', () => {
  it('does not spend the token when the page opens, only on the button', async () => {
    page.url = new URL('http://localhost/verify-email?token=abc123');
    verifyEmail.mockResolvedValue(undefined);
    render(VerifyEmailPage);
    await screen.findByRole('button', { name: 'Verify email' });
    expect(verifyEmail).not.toHaveBeenCalled();
    await confirm();
    await waitFor(() => expect(verifyEmail).toHaveBeenCalledTimes(1));
  });


  beforeEach(() => {
    localStorage.clear();
    verifyEmail.mockReset();
    getState.mockReset();
    resendVerification.mockReset();
    getState.mockResolvedValue({ tutorialCompleted: true, tutorialSkipped: false });
    authStore.clearAuth();
  });

  it('consumes the token from the url and confirms', async () => {
    page.url = new URL('http://localhost/verify-email?token=abc123');
    verifyEmail.mockResolvedValue(undefined);
    render(VerifyEmailPage);
    await confirm();
    await waitFor(() => expect(screen.getByText('Email verified')).toBeTruthy());
    expect(verifyEmail).toHaveBeenCalledWith('abc123', null);
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeTruthy();
  });

  it('sends the session when signed in and links to the dashboard', async () => {
    authStore.setAuth({ id: 'u1', email: 'a@b.c', name: 'A' }, 'session-1');
    page.url = new URL('http://localhost/verify-email?token=abc123');
    verifyEmail.mockResolvedValue(undefined);
    render(VerifyEmailPage);
    await confirm();
    await waitFor(() => expect(screen.getByText('Email verified')).toBeTruthy());
    expect(verifyEmail).toHaveBeenCalledWith('abc123', 'session-1');
    await waitFor(() => expect(screen.getByRole('link', { name: 'Go to dashboard' })).toBeTruthy());
    expect(screen.getByRole('link', { name: 'Go to dashboard' }).getAttribute('href')).toBe('/dashboard');
  });

  it('signed in with unfinished onboarding shows Continue setup to /onboarding', async () => {
    authStore.setAuth({ id: 'u1', email: 'a@b.c', name: 'A' }, 'session-1');
    page.url = new URL('http://localhost/verify-email?token=abc123');
    verifyEmail.mockResolvedValue(undefined);
    getState.mockResolvedValue({ tutorialCompleted: false, tutorialSkipped: false });
    render(VerifyEmailPage);
    await confirm();
    const link = await screen.findByRole('link', { name: 'Continue setup' });
    expect(link.getAttribute('href')).toBe('/onboarding');
  });

  it('signed in with skipped onboarding shows Go to dashboard', async () => {
    authStore.setAuth({ id: 'u1', email: 'a@b.c', name: 'A' }, 'session-1');
    page.url = new URL('http://localhost/verify-email?token=abc123');
    verifyEmail.mockResolvedValue(undefined);
    getState.mockResolvedValue({ tutorialCompleted: false, tutorialSkipped: true });
    render(VerifyEmailPage);
    await confirm();
    await waitFor(() => expect(screen.getByRole('link', { name: 'Go to dashboard' })).toBeTruthy());
    expect(screen.queryByRole('link', { name: 'Continue setup' })).toBeNull();
  });

  it('shows the failure for an invalid or used token', async () => {
    page.url = new URL('http://localhost/verify-email?token=used');
    verifyEmail.mockRejectedValue(new Error('This verification link is invalid, expired or was already used.'));
    render(VerifyEmailPage);
    await confirm();
    await waitFor(() => expect(screen.getByText('Verification failed')).toBeTruthy());
    expect(screen.getByText('This verification link is invalid, expired or was already used.')).toBeTruthy();
  });

  it('reports a missing token without calling the api', async () => {
    page.url = new URL('http://localhost/verify-email');
    render(VerifyEmailPage);
    await waitFor(() => expect(screen.getByText('This verification link is missing its token.')).toBeTruthy());
    expect(verifyEmail).not.toHaveBeenCalled();
  });

  it('an expired link offers a new one to a signed-out visitor, for the address they type', async () => {
    page.url = new URL('http://localhost/verify-email?token=old');
    verifyEmail.mockRejectedValue(new Error('This verification link is invalid, expired or was already used.'));
    resendVerification.mockResolvedValue(undefined);
    render(VerifyEmailPage);
    await confirm();
    const input = await screen.findByLabelText('Your email address');
    await fireEvent.input(input, { target: { value: 'me@example.com' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send a new link' }));
    await waitFor(() => expect(resendVerification).toHaveBeenCalledWith(null, 'me@example.com'));
    await screen.findByText(/a new verification email is on its way/);
  });

  it('an expired link resends for the signed-in user without asking the address', async () => {
    authStore.setAuth({ id: 'u1', email: 'a@b.c', name: 'A' }, 'session-1');
    page.url = new URL('http://localhost/verify-email?token=old');
    verifyEmail.mockRejectedValue(new Error('expired'));
    resendVerification.mockResolvedValue(undefined);
    render(VerifyEmailPage);
    await confirm();
    await fireEvent.click(await screen.findByRole('button', { name: 'Send a new link' }));
    expect(screen.queryByLabelText('Your email address')).toBeNull();
    await waitFor(() => expect(resendVerification).toHaveBeenCalledWith('session-1', undefined));
  });
});
