import { getApiBaseUrl } from '$lib/config';
import { apiErrorMessage } from '$lib/utils/email-verification';
import { getAuthToken } from '$lib/utils/auth';

export type TrackerProvider = 'github' | 'linear' | 'jira';

export interface Integration {
  id: string;
  provider: TrackerProvider;
  name: string;
  account: string;
  status: 'ok' | 'reconnect';
  site?: string;
  email?: string;
  createdAt: string;
}

export interface ProjectDestination {
  projectId: string;
  integrationId: string;
  destinationId: string;
  destinationName: string;
  issueTypeId: string | null;
  issueTypeName: string | null;
  labels: string[];
}

export interface TrackerDestination {
  id: string;
  name: string;
  isPublic: boolean | null;
}

export interface TrackerCredentials {
  token?: string;
  apiKey?: string;
  site?: string;
  email?: string;
}

export interface SetDestinationInput {
  integrationId: string;
  destinationId: string;
  issueTypeId?: string;
  labels: string[];
}

export class IntegrationsAPI {
  constructor(private getToken: () => string | null) {}

  private async request<T>(path: string, fallback: string, options: RequestInit = {}): Promise<T> {
    const token = this.getToken();
    if (!token) throw new Error('Not authenticated');
    const response = await fetch(`${getApiBaseUrl()}/integrations${path}`, {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        Authorization: `Bearer ${token}`,
      },
    });
    if (response.status === 204) return undefined as T;
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(apiErrorMessage(body.error, fallback));
    return body as T;
  }

  list(organizationId: string) {
    return this.request<{ integrations: Integration[]; destinations: ProjectDestination[]; encryptionAvailable: boolean }>(
      `?organizationId=${organizationId}`,
      'Could not load integrations'
    );
  }

  create(organizationId: string, name: string, credentials: TrackerCredentials & { provider: TrackerProvider }) {
    return this.request<{ integration: Integration }>('', 'Could not connect the tracker', {
      method: 'POST',
      body: JSON.stringify({ organizationId, name, credentials }),
    });
  }

  update(organizationId: string, id: string, changes: { name?: string; credentials?: TrackerCredentials }) {
    return this.request<{ integration: Integration }>(`/${id}`, 'Could not update the integration', {
      method: 'PUT',
      body: JSON.stringify({ organizationId, ...changes }),
    });
  }

  remove(organizationId: string, id: string) {
    return this.request<void>(`/${id}?organizationId=${organizationId}`, 'Could not remove the integration', {
      method: 'DELETE',
    });
  }

  searchDestinations(organizationId: string, id: string, search: string) {
    const params = new URLSearchParams({ organizationId, search });
    return this.request<{ destinations: TrackerDestination[] }>(
      `/${id}/destinations?${params}`,
      'Could not list destinations'
    );
  }

  issueTypes(organizationId: string, id: string, destinationId: string) {
    const params = new URLSearchParams({ organizationId, destinationId });
    return this.request<{ issueTypes: { id: string; name: string }[] }>(
      `/${id}/issue-types?${params}`,
      'Could not list issue types'
    );
  }

  setDestination(organizationId: string, projectId: string, input: SetDestinationInput) {
    return this.request<{ destination: ProjectDestination }>(
      `/project-destinations/${projectId}`,
      'Could not save the destination',
      { method: 'PUT', body: JSON.stringify({ organizationId, ...input }) }
    );
  }

  removeDestination(organizationId: string, projectId: string) {
    return this.request<void>(
      `/project-destinations/${projectId}?organizationId=${organizationId}`,
      'Could not remove the destination',
      { method: 'DELETE' }
    );
  }
}

export const integrationsAPI = new IntegrationsAPI(getAuthToken);
