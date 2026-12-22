import { weakPasswordMessage } from '$lib/utils/weak-password';
import { getApiBaseUrl } from '$lib/config';

export interface RegisterInput {
  email: string;
  password: string;
  name: string;
  /** Sent only when the backend advertises terms (auth config `termsUrl`). */
  acceptTerms?: boolean;
}

export interface LoginInput {
  email: string;
  password: string;
}

export interface AuthResponse {
  user: {
    id: string;
    email: string;
    name: string;
  };
  session: {
    token: string;
    expiresAt: string;
  };
}

// Registration can succeed (201) without a session when the backend's
// auto-login fails transiently; the account is then recoverable via /login.
export interface RegisterResponse {
  user: AuthResponse['user'];
  session?: AuthResponse['session'];
}

export interface ErrorResponse {
  error: string;
  details?: any;
  code?: string;
  redirectUrl?: string;
}

/** A failed login. `code` and `redirectUrl` are set when the server asks for another sign-in method. */
export class LoginError extends Error {
  code?: string;
  redirectUrl?: string;

  constructor(message: string, code?: string, redirectUrl?: string) {
    super(message);
    this.name = 'LoginError';
    this.code = typeof code === 'string' ? code : undefined;
    this.redirectUrl = typeof redirectUrl === 'string' ? redirectUrl : undefined;
  }
}

export interface AuthProvider {
  id: string;
  type: 'local' | 'oidc' | 'ldap';
  name: string;
  slug: string;
  icon: string | null;
  isDefault: boolean;
  displayOrder: number;
  supportsRedirect: boolean;
}

export interface UserIdentity {
  id: string;
  provider: AuthProvider;
  providerUserId: string;
  lastLoginAt: string | null;
  createdAt: string;
}

export interface AuthConfig {
  authMode: 'standard' | 'none';
  signupEnabled: boolean;
  /** Present (true) only when the host configured the external upgrade handoff. */
  upgradeEnabled?: boolean;
  /** Present only while the backend receives OTLP over gRPC. */
  otlpGrpc?: { port: number; tls: boolean; publicUrl?: string };
  /** Public config of enabled backend extensions, keyed by extension name. */
  extensions?: Record<string, Record<string, unknown>>;
  /** Present (true) only when REQUIRE_EMAIL_VERIFICATION is on. */
  emailVerificationRequired?: boolean;
  /** Present (true) only when SMTP and the local provider are available. */
  passwordResetEnabled?: boolean;
  /** Present only when the host requires Terms and Privacy acceptance. */
  termsUrl?: string;
  privacyUrl?: string;
  termsVersion?: string;
}

export class AuthAPI {
  async register(input: RegisterInput): Promise<RegisterResponse> {
    const response = await fetch(`${getApiBaseUrl()}/auth/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      const error: ErrorResponse = await response
        .json()
        .catch(() => ({ error: response.statusText }));
      throw new Error(weakPasswordMessage(error) ?? (error.error || 'Registration failed'));
    }

    return response.json();
  }

  async login(input: LoginInput): Promise<AuthResponse> {
    const response = await fetch(`${getApiBaseUrl()}/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      const error: ErrorResponse = await response
        .json()
        .catch(() => ({ error: response.statusText }));
      throw new LoginError(error.error || 'Login failed', error.code, error.redirectUrl);
    }

    return response.json();
  }

  async logout(token: string): Promise<void> {
    const response = await fetch(`${getApiBaseUrl()}/auth/logout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({}),
    });

    if (!response.ok) {
      const error: ErrorResponse = await response
        .json()
        .catch(() => ({ error: response.statusText }));
      throw new Error(error.error || 'Logout failed');
    }
  }

  async getMe(token?: string | null): Promise<{ user: any; authMode?: 'none' }> {
    const headers: HeadersInit = {};
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const response = await fetch(`${getApiBaseUrl()}/auth/me`, {
      headers,
    });

    if (!response.ok) {
      const error: ErrorResponse = await response
        .json()
        .catch(() => ({ error: response.statusText }));
      throw Object.assign(new Error(error.error || 'Failed to get user info'), {
        status: response.status,
      });
    }

    return response.json();
  }

  async getCurrentUserAuthFree(): Promise<{ user: any; authMode: 'none' } | null> {
    try {
      const response = await fetch(`${getApiBaseUrl()}/auth/me`);

      if (!response.ok) {
        return null;
      }

      const data = await response.json();
      if (data.authMode === 'none') {
        return data;
      }
      return null;
    } catch {
      return null;
    }
  }

  // --- External Auth Methods ---

  async getProviders(): Promise<{ providers: AuthProvider[] }> {
    const response = await fetch(`${getApiBaseUrl()}/auth/providers`);

    if (!response.ok) {
      const error: ErrorResponse = await response
        .json()
        .catch(() => ({ error: response.statusText }));
      throw new Error(error.error || 'Failed to get auth providers');
    }

    return response.json();
  }

  async getOidcAuthorizationUrl(
    providerSlug: string,
    redirectUri?: string
  ): Promise<{ url: string; state: string; provider: string }> {
    const params = new URLSearchParams();
    if (redirectUri) {
      params.set('redirect_uri', redirectUri);
    }

    const response = await fetch(
      `${getApiBaseUrl()}/auth/providers/${providerSlug}/authorize?${params.toString()}`
    );

    if (!response.ok) {
      const error: ErrorResponse = await response
        .json()
        .catch(() => ({ error: response.statusText }));
      throw new Error(error.error || 'Failed to get authorization URL');
    }

    return response.json();
  }

  async loginWithLdap(
    providerSlug: string,
    username: string,
    password: string
  ): Promise<AuthResponse & { isNewUser: boolean }> {
    const response = await fetch(`${getApiBaseUrl()}/auth/providers/${providerSlug}/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ username, password }),
    });

    if (!response.ok) {
      const error: ErrorResponse = await response
        .json()
        .catch(() => ({ error: response.statusText }));
      throw new LoginError(error.error || 'Login failed', error.code, error.redirectUrl);
    }

    return response.json();
  }

  async getUserIdentities(token: string): Promise<{ identities: UserIdentity[] }> {
    const response = await fetch(`${getApiBaseUrl()}/auth/me/identities`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!response.ok) {
      const error: ErrorResponse = await response
        .json()
        .catch(() => ({ error: response.statusText }));
      throw new Error(error.error || 'Failed to get identities');
    }

    return response.json();
  }

  async unlinkIdentity(token: string, identityId: string): Promise<void> {
    const response = await fetch(`${getApiBaseUrl()}/auth/me/identities/${identityId}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!response.ok) {
      const error: ErrorResponse = await response
        .json()
        .catch(() => ({ error: response.statusText }));
      throw new Error(error.error || 'Failed to unlink identity');
    }
  }

  /** Consume an email verification token. Sends the session when signed in. */
  async verifyEmail(token: string, sessionToken?: string | null): Promise<void> {
    const response = await fetch(`${getApiBaseUrl()}/auth/verify-email`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
      },
      body: JSON.stringify({ token }),
    });

    if (!response.ok) {
      throw new Error('This verification link is invalid, expired or was already used.');
    }
  }

  /**
   * Ask for a new verification email: for the signed-in user, or (signed out)
   * for the given address. Always succeeds unless the request fails.
   */
  async resendVerification(sessionToken: string | null, email?: string): Promise<void> {
    const response = await fetch(`${getApiBaseUrl()}/auth/resend-verification`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
      },
      body: JSON.stringify(!sessionToken && email ? { email } : {}),
    });

    if (!response.ok) {
      throw new Error(
        response.status === 429
          ? 'Too many requests. Please wait a while before asking for another email.'
          : 'Could not send the verification email'
      );
    }
  }

  /** Accept the current Terms and Privacy Policy version for the signed-in user. */
  async acceptTerms(sessionToken: string | null, version: string): Promise<void> {
    const response = await fetch(`${getApiBaseUrl()}/auth/accept-terms`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
      },
      body: JSON.stringify({ version }),
    });

    if (!response.ok) {
      throw new Error(
        response.status === 409
          ? 'The terms were updated in the meantime. Reload the page and review them again.'
          : 'Could not record your acceptance. Please try again.'
      );
    }
  }

  /**
   * Ask for a password reset link. Resolves for every outcome the server
   * hides on purpose (unknown, SSO-only, disabled, cooldown). Rejects only
   * on validation errors, rate limiting and network failures.
   */
  async requestPasswordReset(email: string): Promise<void> {
    const response = await fetch(`${getApiBaseUrl()}/auth/password-reset/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });

    if (response.status === 429) {
      throw new Error('rate_limited');
    }
    if (response.status === 404) {
      throw new Error('password_reset_unavailable');
    }
    if (response.status === 400) {
      throw new Error('invalid_request');
    }
  }

  /** Set a new password with a reset token. */
  async confirmPasswordReset(token: string, password: string): Promise<void> {
    const response = await fetch(`${getApiBaseUrl()}/auth/password-reset/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, password }),
    });

    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      if (body?.error === 'invalid_or_expired_token') {
        throw new Error('invalid_or_expired_token');
      }
      const weak = weakPasswordMessage(body);
      if (weak) throw new Error(weak);
      throw new Error(response.status === 429 ? 'rate_limited' : 'Could not reset the password');
    }
  }

  private authConfigRequest: Promise<AuthConfig> | null = null;

  /** Several parts of the shell ask for it as a page opens: they share one request. Never cached after it. */
  getAuthConfig(): Promise<AuthConfig> {
    this.authConfigRequest ??= this.fetchAuthConfig().finally(() => {
      this.authConfigRequest = null;
    });
    return this.authConfigRequest;
  }

  private async fetchAuthConfig(): Promise<AuthConfig> {
    const response = await fetch(`${getApiBaseUrl()}/auth/config`);

    if (!response.ok) {
      // Default to standard mode if config endpoint fails
      return { authMode: 'standard', signupEnabled: true };
    }

    return response.json();
  }
}

export const authAPI = new AuthAPI();
