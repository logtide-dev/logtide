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
  unreadCount: number;
  /** When the newest notification matching the request arrived. */
  newest: string | null;
}

export interface NotificationFilters {
  organizationId?: string;
  type?: Notification['type'];
}

export interface NotificationDeletion extends NotificationFilters {
  /** The `newest` of the list on screen: nothing that arrived later is deleted. */
  before?: string;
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

  async markAsRead(notificationId: string): Promise<void> {
    await this.request(`/notifications/${notificationId}/read`, {
      method: 'PUT',
      body: JSON.stringify({}),
    });
  }

  async markAllAsRead(): Promise<void> {
    await this.request('/notifications/read-all', {
      method: 'PUT',
      body: JSON.stringify({}),
    });
  }

  async deleteNotification(notificationId: string): Promise<void> {
    await this.request(`/notifications/${notificationId}`, {
      method: 'DELETE',
    });
  }

  async deleteAllNotifications(filters: NotificationDeletion = {}): Promise<void> {
    const params = new URLSearchParams();
    if (filters.organizationId) params.set('organizationId', filters.organizationId);
    if (filters.type) params.set('type', filters.type);
    if (filters.before) params.set('before', filters.before);
    const queryString = params.toString();
    await this.request(`/notifications/all${queryString ? `?${queryString}` : ''}`, {
      method: 'DELETE',
    });
  }
}
