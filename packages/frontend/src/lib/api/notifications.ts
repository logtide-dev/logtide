import { getApiBaseUrl } from '$lib/config';

export interface Notification {
  id: string;
  userId: string;
  type: 'alert' | 'system' | 'organization_invite' | 'project_update' | 'monitoring' | 'project_health' | 'hardware';
  title: string;
  message: string;
  read: boolean;
  organizationId: string | null;
  projectId: string | null;
  organizationName?: string;
  organizationSlug?: string;
  projectName?: string;
  metadata: any;
  createdAt: Date;
}

export interface GetNotificationsResponse {
  notifications: Notification[];
  total: number;
  /** Unread among those the organization and type filters match. */
  matchingUnread: number;
  /** Unread in all, as the bell shows. */
  unreadCount: number;
  /** When the newest notification matching the request arrived. */
  newest: string | null;
}

export interface NotificationFilters {
  organizationId?: string;
  type?: Notification['type'];
}

export interface NotificationsSeen extends NotificationFilters {
  /** The `newest` of the list on screen: nothing that arrived later is touched. */
  before?: string;
}

export interface NotificationDeletion extends NotificationsSeen {
  unreadOnly?: boolean;
}

function seenQuery(filters: NotificationDeletion): string {
  const params = new URLSearchParams();
  if (filters.organizationId) params.set('organizationId', filters.organizationId);
  if (filters.type) params.set('type', filters.type);
  if (filters.unreadOnly) params.set('unreadOnly', 'true');
  if (filters.before) params.set('before', filters.before);
  const query = params.toString();
  return query ? `?${query}` : '';
}

/** A request that never answers must not hold back the next one. */
const TIMEOUT_MS = 15_000;

export interface NotificationSummary {
  /** Capped at 100 by the server. */
  unreadCount: number;
  latestUnreadId: string | null;
}

export class NotificationsAPI {
  constructor(private getToken: () => string | null) { }

  private async request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const token = this.getToken();
    if (!token) {
      throw new Error('No authentication token available');
    }

    const response = await fetch(`${getApiBaseUrl()}${path}`, {
      ...options,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        Authorization: `Bearer ${token}`,
        ...options.headers,
      },
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Request failed' }));
      throw Object.assign(new Error(error.error || `HTTP ${response.status}`), { status: response.status });
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return response.json();
  }

  getSummary(): Promise<NotificationSummary> {
    return this.request('/notifications/summary');
  }

  async getNotifications(options?: NotificationFilters & {
    unreadOnly?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<GetNotificationsResponse> {
    const params = new URLSearchParams();
    if (options?.organizationId) params.set('organizationId', options.organizationId);
    if (options?.type) params.set('type', options.type);
    if (options?.unreadOnly) params.set('unreadOnly', 'true');
    if (options?.limit) params.set('limit', options.limit.toString());
    if (options?.offset) params.set('offset', options.offset.toString());

    const queryString = params.toString();
    return this.request(`/notifications${queryString ? `?${queryString}` : ''}`);
  }

  async mark(ids: string[], read: boolean): Promise<void> {
    await this.request('/notifications/read', {
      method: 'PUT',
      body: JSON.stringify({ ids, read }),
    });
  }

  async markAllAsRead(filters: NotificationsSeen = {}): Promise<void> {
    await this.request(`/notifications/read-all${seenQuery(filters)}`, {
      method: 'PUT',
      body: JSON.stringify({}),
    });
  }

  async deleteNotifications(ids: string[]): Promise<void> {
    await this.request('/notifications/delete', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
  }

  async deleteAllNotifications(filters: NotificationDeletion = {}): Promise<void> {
    await this.request(`/notifications/all${seenQuery(filters)}`, {
      method: 'DELETE',
    });
  }
}
