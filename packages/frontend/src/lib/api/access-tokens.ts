import type { AccessTokenDto, CreateAccessTokenInput as ParsedCreateAccessTokenInput } from '@logtide/shared';

/** The server defaults writeScopes to [], so callers may omit it. */
type CreateAccessTokenInput = Omit<ParsedCreateAccessTokenInput, 'writeScopes'> & {
  writeScopes?: ParsedCreateAccessTokenInput['writeScopes'];
};
import { getApiBaseUrl } from '$lib/config';
import { apiErrorMessage } from '$lib/utils/email-verification';
import { getAuthToken } from '$lib/utils/auth';

export interface CreateAccessTokenResponse {
  /** The full token. Returned once, never stored or shown again. */
  token: string;
  record: AccessTokenDto;
}

export class AccessTokensAPI {
  constructor(private getToken: () => string | null) {}

  private async request(path: string, options: RequestInit = {}): Promise<Response> {
    const token = this.getToken();
    if (!token) {
      throw new Error('Not authenticated');
    }

    return fetch(`${getApiBaseUrl()}/access-tokens${path}`, {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        Authorization: `Bearer ${token}`,
        ...options.headers,
      },
    });
  }

  private async list(path: string): Promise<{ tokens: AccessTokenDto[] }> {
    const response = await this.request(path);
    if (!response.ok) {
      throw new Error('Failed to fetch access tokens');
    }
    return response.json();
  }

  private async create(path: string, body: CreateAccessTokenInput): Promise<CreateAccessTokenResponse> {
    const response = await this.request(path, { method: 'POST', body: JSON.stringify(body) });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(apiErrorMessage(error.error, 'Failed to create access token'));
    }
    return response.json();
  }

  private async revoke(path: string): Promise<void> {
    const response = await this.request(path, { method: 'DELETE' });
    if (!response.ok && response.status !== 204) {
      const error = await response.json().catch(() => ({}));
      throw new Error(apiErrorMessage(error.error, 'Failed to revoke access token'));
    }
  }

  listPersonal() {
    return this.list('');
  }

  createPersonal(body: CreateAccessTokenInput) {
    return this.create('', body);
  }

  revokePersonal(id: string) {
    return this.revoke(`/${id}`);
  }

  listForOrg(organizationId: string) {
    return this.list(`/organizations/${organizationId}`);
  }

  createForOrg(organizationId: string, body: CreateAccessTokenInput) {
    return this.create(`/organizations/${organizationId}`, body);
  }

  revokeForOrg(organizationId: string, id: string) {
    return this.revoke(`/organizations/${organizationId}/${id}`);
  }
}

export const accessTokensAPI = new AccessTokensAPI(getAuthToken);
