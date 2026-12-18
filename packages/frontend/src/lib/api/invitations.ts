import type { PendingInvitation, OrgRole } from '@logtide/shared';
import { getApiBaseUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';
import { apiErrorWithCode } from '$lib/utils/capability-error';

export interface InviteUserInput {
  email: string;
  role: OrgRole;
}

export interface InviteResult {
  type: 'notification_sent' | 'email_sent';
  message: string;
}

export interface InvitationPreview {
  email: string;
  role: OrgRole;
  organizationName: string;
  /** null when the inviter has since deleted the account */
  inviterName: string | null;
  expiresAt: Date;
}

export interface AcceptInvitationResult {
  success: boolean;
  organizationId: string;
  role: OrgRole;
}

export class InvitationsAPI {
  constructor(private getToken: () => string | null) {}

  private async request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const token = this.getToken();

    const headers: Record<string, string> = {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    };

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const response = await fetch(`${getApiBaseUrl()}${path}`, {
      ...options,
      headers: {
        ...headers,
        ...options.headers,
      },
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Request failed' }));
      throw apiErrorWithCode(error, `HTTP ${response.status}`, response.status);
    }

    // Handle 204 No Content responses
    if (response.status === 204) {
      return undefined as T;
    }

    return response.json();
  }

  async getInvitationByToken(token: string): Promise<InvitationPreview> {
    const result = await this.request<any>(`/invitations/token/${token}`);
    return {
      ...result,
      expiresAt: new Date(result.expiresAt),
    };
  }

  async acceptInvitation(token: string): Promise<AcceptInvitationResult> {
    return this.request('/invitations/accept', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
  }

  async inviteUser(organizationId: string, input: InviteUserInput): Promise<InviteResult> {
    return this.request(`/invitations/${organizationId}/invite`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async getPendingInvitations(organizationId: string): Promise<{ invitations: PendingInvitation[] }> {
    const result = await this.request<{ invitations: any[] }>(`/invitations/${organizationId}`);
    return {
      invitations: result.invitations.map((inv) => ({
        ...inv,
        expiresAt: new Date(inv.expiresAt),
        createdAt: new Date(inv.createdAt),
      })),
    };
  }

  async revokeInvitation(organizationId: string, invitationId: string): Promise<void> {
    await this.request(`/invitations/${organizationId}/${invitationId}`, {
      method: 'DELETE',
    });
  }

  async resendInvitation(organizationId: string, invitationId: string): Promise<{ success: boolean; message: string }> {
    return this.request(`/invitations/${organizationId}/${invitationId}/resend`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }
}

export const invitationsAPI = new InvitationsAPI(getAuthToken);
