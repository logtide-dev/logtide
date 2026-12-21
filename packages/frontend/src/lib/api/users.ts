import { weakPasswordMessage } from '$lib/utils/weak-password';
import { getApiBaseUrl } from '$lib/config';

export interface UpdateUserInput {
  name?: string;
  email?: string;
  currentPassword?: string;
  newPassword?: string;
}

/**
 * Accounts with a password send it; SSO-only accounts type their email address
 * and need a session signed in within the last 15 minutes
 * (403 RECENT_SIGN_IN_REQUIRED otherwise).
 */
export interface DeleteUserInput {
  password?: string;
  confirmEmail?: string;
}

export interface OwnedOrganization {
  id: string;
  name: string;
  slug: string;
  memberCount: number;
  otherMemberCount: number;
}

export interface AccountInfo {
  /** False for accounts that sign in with SSO only. */
  hasPassword: boolean;
  ownedOrganizations: OwnedOrganization[];
}

export interface UserProfile {
  id: string;
  email: string;
  name: string;
  is_admin?: boolean;
  createdAt: Date;
  lastLogin: Date | null;
}

export class UsersAPI {
  constructor(private getToken: () => string | null) { }

  private async request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const token = this.getToken();
    if (!token) {
      throw new Error('No authentication token available');
    }

    const response = await fetch(`${getApiBaseUrl()}${path}`, {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        Authorization: `Bearer ${token}`,
        ...options.headers,
      },
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Request failed' }));
      const err = new Error(weakPasswordMessage(error) ?? (error.error || `HTTP ${response.status}`)) as Error & {
        code?: string;
      };
      // Machine-readable reason, e.g. RECENT_SIGN_IN_REQUIRED on account delete.
      if (typeof error.code === 'string') err.code = error.code;
      throw err;
    }

    // Handle 204 No Content responses (like DELETE)
    if (response.status === 204) {
      return undefined as T;
    }

    return response.json();
  }

  async getCurrentUser(): Promise<{ user: UserProfile }> {
    return this.request('/auth/me');
  }

  async getAccount(): Promise<AccountInfo> {
    return this.request('/auth/me/account');
  }

  async updateCurrentUser(input: UpdateUserInput): Promise<{ user: UserProfile }> {
    return this.request('/auth/me', {
      method: 'PUT',
      body: JSON.stringify(input),
    });
  }

  async deleteCurrentUser(input: DeleteUserInput): Promise<void> {
    await this.request('/auth/me', {
      method: 'DELETE',
      body: JSON.stringify(input),
    });
  }
}
