import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const { getAuthConfig, getProviders, login, loginWithLdap, discoveryFactory, getOidcAuthorizationUrl } = vi.hoisted(() => ({
  getOidcAuthorizationUrl: vi.fn(),
  getAuthConfig: vi.fn(),
  getProviders: vi.fn(),
  login: vi.fn(),
  loginWithLdap: vi.fn(),
  discoveryFactory: vi.fn(),
}));

vi.mock('$lib/api/auth', () => ({
  authAPI: { getAuthConfig, getProviders, login, loginWithLdap, getOidcAuthorizationUrl },
}));

vi.mock('$lib/extensions/registry', async (importActual) => {
  const actual = await importActual<typeof import('$lib/extensions/registry')>();
  return { ...actual, extensionLoginDiscovery: discoveryFactory };
});

import LoginPage from './+page.svelte';
import { page } from '../../test-stubs/app-state';

const LOCAL = {
  id: 'p-local',
  type: 'local',
  name: 'Email',
  slug: 'local',
  icon: null,
  isDefault: true,
  displayOrder: 0,
  supportsRedirect: false,
};
const OIDC = { ...LOCAL, id: 'p-oidc', type: 'oidc', name: 'Acme SSO', slug: 'acme', supportsRedirect: true };

describe('/login page', () => {
  beforeEach(() => {
    localStorage.clear();
    getAuthConfig.mockReset();
    getProviders.mockReset();
    login.mockReset();
    loginWithLdap.mockReset();
    discoveryFactory.mockReset();
    discoveryFactory.mockReturnValue(null);
    page.url = new URL('http://localhost/login');
    getAuthConfig.mockResolvedValue({ authMode: 'standard', signupEnabled: true });
    getProviders.mockResolvedValue({ providers: [LOCAL] });
  });

  it('shows Forgot password? only when passwordResetEnabled', async () => {
    const first = render(LoginPage);
    await screen.findByLabelText('Email');
    expect(screen.queryByRole('link', { name: 'Forgot password?' })).toBeNull();
    first.unmount();

    getAuthConfig.mockResolvedValue({ authMode: 'standard', signupEnabled: true, passwordResetEnabled: true });
    render(LoginPage);
    expect(await screen.findByRole('link', { name: 'Forgot password?' })).toBeTruthy();
  });

  it('forgot link keeps the redirect param off the url', async () => {
    page.url = new URL('http://localhost/login?redirect=%2Fdashboard%2Fx');
    getAuthConfig.mockResolvedValue({ authMode: 'standard', signupEnabled: true, passwordResetEnabled: true });
    render(LoginPage);
    const link = await screen.findByRole('link', { name: 'Forgot password?' });
    expect(link.getAttribute('href')).toBe('/forgot-password');
  });

  it('keeps the invitation redirect across the OIDC round trip', async () => {
    sessionStorage.clear();
    vi.stubGlobal('location', { ...window.location, href: 'http://localhost/login' });
    page.url = new URL('http://localhost/login?redirect=%2Finvite%2Ftok-1');
    getProviders.mockResolvedValue({ providers: [LOCAL, OIDC] });
    getOidcAuthorizationUrl.mockResolvedValue({ url: 'https://idp.example.com/authorize' });
    render(LoginPage);
    await fireEvent.click(await screen.findByRole('button', { name: /Acme SSO/ }));
    await waitFor(() => expect(getOidcAuthorizationUrl).toHaveBeenCalledWith('acme'));
    await waitFor(() => expect(sessionStorage.getItem('logtide.postAuthRedirect')).toBe('/invite/tok-1'));
    vi.unstubAllGlobals();
  });

  it('button is "Sign in" when email is the only provider', async () => {
    render(LoginPage);
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeTruthy();
  });

  it('button is "Sign in with email" when an OIDC provider exists', async () => {
    getProviders.mockResolvedValue({ providers: [LOCAL, OIDC] });
    render(LoginPage);
    expect(await screen.findByRole('button', { name: 'Sign in with email' })).toBeTruthy();
  });

  describe('two step login', () => {
    const assign = vi.fn();
    const discover = vi.fn();

    beforeEach(() => {
      assign.mockReset();
      discover.mockReset();
      vi.stubGlobal('location', { ...window.location, assign });
      discoveryFactory.mockReturnValue(discover);
    });

    async function enterEmail(value = 'a@acme.io') {
      const input = await screen.findByLabelText('Email');
      await fireEvent.input(input, { target: { value } });
      await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    }

    it('without discovery shows the password right away and no Continue', async () => {
      discoveryFactory.mockReturnValue(null);
      render(LoginPage);
      expect(await screen.findByLabelText('Password')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    });

    it('starts with only the email and Continue when discovery exists', async () => {
      render(LoginPage);
      await screen.findByLabelText('Email');
      expect(screen.queryByLabelText('Password')).toBeNull();
      expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy();
    });

    it('null result reveals the password with a read-only email', async () => {
      discover.mockResolvedValue(null);
      render(LoginPage);
      await enterEmail();
      const pw = await screen.findByLabelText('Password');
      expect(pw).toBeTruthy();
      expect((screen.getByLabelText('Email') as HTMLInputElement).readOnly).toBe(true);
      expect(discover).toHaveBeenCalledWith('a@acme.io');
      expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();

      await fireEvent.click(screen.getByRole('button', { name: 'Use a different email' }));
      expect(screen.queryByLabelText('Password')).toBeNull();
      expect((screen.getByLabelText('Email') as HTMLInputElement).readOnly).toBe(false);
      expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy();
    });

    it('a redirect result offers single sign-on and a password fallback', async () => {
      discover.mockResolvedValue({ redirectUrl: 'https://idp.example/start' });
      render(LoginPage);
      await enterEmail();
      const sso = await screen.findByRole('button', { name: 'Continue with single sign-on' });
      await fireEvent.click(sso);
      expect(assign).toHaveBeenCalledWith('https://idp.example/start');

      await fireEvent.click(screen.getByRole('button', { name: 'Sign in with a password instead' }));
      expect(await screen.findByLabelText('Password')).toBeTruthy();
    });

    describe('with email and password sign-in turned off', () => {
      beforeEach(() => {
        getProviders.mockResolvedValue({ providers: [OIDC] });
      });

      it('keeps the email step for the single sign-on lookup', async () => {
        render(LoginPage);
        await screen.findByLabelText('Email');
        expect(screen.queryByLabelText('Password')).toBeNull();
        expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy();
      });

      it('a redirect result offers single sign-on and no password fallback', async () => {
        discover.mockResolvedValue({ redirectUrl: 'https://idp.example/start' });
        render(LoginPage);
        await enterEmail();
        await screen.findByRole('button', { name: 'Continue with single sign-on' });
        expect(screen.queryByRole('button', { name: 'Sign in with a password instead' })).toBeNull();
      });

      it('a null result says so instead of asking for a password', async () => {
        discover.mockResolvedValue(null);
        render(LoginPage);
        await enterEmail();
        expect(await screen.findByText('No single sign-on is set up for this email address.')).toBeTruthy();
        expect(screen.queryByLabelText('Password')).toBeNull();
      });

      it('without an extension there is no email form at all', async () => {
        discoveryFactory.mockReturnValue(null);
        render(LoginPage);
        await waitFor(() => expect(getProviders).toHaveBeenCalled());
        await waitFor(() => expect(screen.queryByLabelText('Email')).toBeNull());
        expect(screen.queryByLabelText('Password')).toBeNull();
      });
    });

    it('rejects an invalid email without calling discovery', async () => {
      render(LoginPage);
      const input = await screen.findByLabelText('Email');
      await fireEvent.input(input, { target: { value: 'nope' } });
      // Submit the form directly: jsdom would otherwise block it on native validation.
      await fireEvent.submit(input.closest('form')!);
      expect(await screen.findByText('Please enter a valid email')).toBeTruthy();
      expect(discover).not.toHaveBeenCalled();
    });

    it('a throwing discovery falls back to the password field', async () => {
      discover.mockRejectedValue(new Error('boom'));
      render(LoginPage);
      await enterEmail();
      expect(await screen.findByLabelText('Password')).toBeTruthy();
    });

    it('sso_required with a valid redirectUrl shows the error and the SSO button', async () => {
      discoveryFactory.mockReturnValue(null);
      login.mockRejectedValue(
        Object.assign(new Error('Sign in with single sign-on to continue'), {
          code: 'sso_required',
          redirectUrl: 'https://idp.example/start',
        })
      );
      render(LoginPage);
      await fireEvent.input(await screen.findByLabelText('Email'), { target: { value: 'a@acme.io' } });
      await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'secret' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      expect(await screen.findByText('Sign in with single sign-on to continue')).toBeTruthy();
      const sso = await screen.findByRole('button', { name: 'Continue with single sign-on' });
      await fireEvent.click(sso);
      expect(assign).toHaveBeenCalledWith('https://idp.example/start');
    });

    it('sso_required with an unsafe redirectUrl shows no SSO button', async () => {
      discoveryFactory.mockReturnValue(null);
      login.mockRejectedValue(
        Object.assign(new Error('Sign in with single sign-on to continue'), {
          code: 'sso_required',
          redirectUrl: 'javascript:alert(1)',
        })
      );
      render(LoginPage);
      await fireEvent.input(await screen.findByLabelText('Email'), { target: { value: 'a@acme.io' } });
      await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'secret' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      expect(await screen.findByText('Sign in with single sign-on to continue')).toBeTruthy();
      await waitFor(() => expect(login).toHaveBeenCalled());
      expect(screen.queryByRole('button', { name: 'Continue with single sign-on' })).toBeNull();
    });

    it('editing the email clears a stale SSO prompt', async () => {
      discoveryFactory.mockReturnValue(null);
      login.mockRejectedValue(
        Object.assign(new Error('Sign in with single sign-on to continue'), {
          code: 'sso_required',
          redirectUrl: 'https://idp.example/start',
        })
      );
      render(LoginPage);
      const email = await screen.findByLabelText('Email');
      await fireEvent.input(email, { target: { value: 'a@acme.io' } });
      await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'secret' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      await screen.findByRole('button', { name: 'Continue with single sign-on' });
      await fireEvent.input(email, { target: { value: 'b@other.io' } });
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Continue with single sign-on' })).toBeNull()
      );
    });

    describe('ldap', () => {
      const LDAP = { ...LOCAL, id: 'p-ldap', type: 'ldap', name: 'Corp LDAP', slug: 'corp', supportsRedirect: false };

      async function ldapSubmit(redirectUrl: string) {
        discoveryFactory.mockReturnValue(null);
        getProviders.mockResolvedValue({ providers: [LOCAL, LDAP] });
        loginWithLdap.mockRejectedValue(
          Object.assign(new Error('Sign in with single sign-on to continue'), {
            code: 'sso_required',
            redirectUrl,
          })
        );
        render(LoginPage);
        await fireEvent.click(await screen.findByRole('button', { name: /Corp LDAP/ }));
        await fireEvent.input(await screen.findByLabelText('Username'), { target: { value: 'jdoe' } });
        await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'secret' } });
        await fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
        await screen.findByText('Sign in with single sign-on to continue');
      }

      it('sso_required with a valid redirectUrl shows the SSO button', async () => {
        await ldapSubmit('https://idp.example/start');
        const sso = await screen.findByRole('button', { name: 'Continue with single sign-on' });
        await fireEvent.click(sso);
        expect(assign).toHaveBeenCalledWith('https://idp.example/start');
      });

      it('sso_required with an unsafe redirectUrl shows no SSO button', async () => {
        await ldapSubmit('javascript:alert(1)');
        expect(screen.queryByRole('button', { name: 'Continue with single sign-on' })).toBeNull();
      });
    });
  });
});
