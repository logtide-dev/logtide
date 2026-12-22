import { getApiBaseUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';

export type ReceiverAdapterType = 'github' | 'uptime' | 'odoo' | 'generic' | 'grafana' | 'alertmanager' | 'wazuh';
export type ReceiverOutput = 'logs' | 'incidents' | 'both';

export interface ReceiverIncidentMapping {
  title: string;
  key: string;
  severity?: string;
  status?: string;
  entity?: string;
  entityType?: 'ip' | 'user' | 'host' | 'service';
  link?: string;
  description?: string;
}

export interface ReceiverIncidentSettings {
  output: ReceiverOutput;
  notify?: boolean;
  mapping?: ReceiverIncidentMapping;
}

export interface ReceiverTestInput {
  name?: string;
  adapterType: ReceiverAdapterType;
  fieldMapping?: ReceiverFieldMapping | null;
  incidentSettings?: ReceiverIncidentSettings | null;
  minLevel?: number | null;
  payload: Record<string, unknown>;
}

export interface ReceiverTestResult {
  /** Why nothing would happen, else null. */
  skipped: string | null;
  logCount: number;
  logs: { service: string; level: string; message: string }[];
  incidents: {
    key: string;
    status: 'open' | 'resolved';
    severity: string;
    title: string;
    description?: string;
    entity?: { type: string; value: string };
    link?: string;
  }[];
  /** 'wazuh': what would be a detection. */
  detections?: { externalRuleId: string; title: string; severity: string }[];
}
export type ReceiverEventStatus = 'pending' | 'processed' | 'skipped' | 'failed';

export interface ReceiverFieldMapping {
  message?: string;
  level?: string;
  service?: string;
  timestamp?: string;
  levelMap?: Record<string, string>;
  defaults?: { level?: string; service?: string };
}

export interface Receiver {
  id: string;
  projectId: string;
  name: string;
  adapterType: ReceiverAdapterType;
  fieldMapping: ReceiverFieldMapping | null;
  incidentSettings?: ReceiverIncidentSettings | null;
  minLevel?: number | null;
  enabled: boolean;
  createdAt: string;
  lastReceivedAt: string | null;
}

export interface ReceiverEvent {
  id: string;
  receiverId: string;
  status: ReceiverEventStatus;
  rawPayload: Record<string, unknown>;
  normalized: unknown | null;
  error: string | null;
  receivedAt: string;
}

export interface CreateReceiverInput {
  name: string;
  adapterType: ReceiverAdapterType;
  fieldMapping?: ReceiverFieldMapping | null;
  incidentSettings?: ReceiverIncidentSettings | null;
  minLevel?: number | null;
}

export interface CreateReceiverResponse {
  id: string;
  token: string;
  ingestPath: string;
  message: string;
}

export interface MappingTestResult {
  log: { time: string; service: string; level: string; message: string } | null;
  error: string | null;
}

export interface ReceiverPatch {
  name?: string;
  enabled?: boolean;
  fieldMapping?: ReceiverFieldMapping | null;
  incidentSettings?: ReceiverIncidentSettings | null;
  /** 'wazuh' only. */
  minLevel?: number | null;
}

export class ReceiversAPI {
  constructor(private getToken: () => string | null) {}

  private async request(path: string, options: RequestInit = {}): Promise<Response> {
    const token = this.getToken();
    if (!token) {
      throw new Error('Not authenticated');
    }

    return fetch(`${getApiBaseUrl()}${path}`, {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        Authorization: `Bearer ${token}`,
        ...options.headers,
      },
    });
  }

  async list(projectId: string): Promise<{ receivers: Receiver[] }> {
    const response = await this.request(`/projects/${projectId}/receivers`);
    if (!response.ok) {
      throw new Error('Failed to fetch receivers');
    }
    return response.json();
  }

  async create(projectId: string, input: CreateReceiverInput): Promise<CreateReceiverResponse> {
    const response = await this.request(`/projects/${projectId}/receivers`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error || 'Failed to create receiver');
    }
    return response.json();
  }

  /** What a pasted message would do. Saves nothing. */
  async test(projectId: string, input: ReceiverTestInput): Promise<ReceiverTestResult> {
    const response = await this.request(`/projects/${projectId}/receivers/test`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || 'Could not try the message');
    }
    return response.json();
  }

  async update(
    projectId: string,
    id: string,
    patch: ReceiverPatch & { expected?: ReceiverPatch }
  ): Promise<void> {
    const response = await this.request(`/projects/${projectId}/receivers/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.details?.[0]?.message ?? error.error ?? 'Failed to update receiver');
    }
  }

  /** What a past event would become with a mapping. Stores nothing. */
  async testMapping(
    projectId: string,
    id: string,
    input: { eventId: string; fieldMapping: ReceiverFieldMapping | null; name?: string }
  ): Promise<MappingTestResult> {
    const response = await this.request(`/projects/${projectId}/receivers/${id}/test-mapping`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.details?.[0]?.message ?? error.error ?? 'Failed to test the mapping');
    }
    return response.json();
  }

  async delete(projectId: string, id: string): Promise<void> {
    const response = await this.request(`/projects/${projectId}/receivers/${id}`, {
      method: 'DELETE',
    });
    if (!response.ok && response.status !== 204) {
      throw new Error('Failed to delete receiver');
    }
  }

  async listEvents(projectId: string, id: string, limit = 50): Promise<{ events: ReceiverEvent[] }> {
    const response = await this.request(`/projects/${projectId}/receivers/${id}/events?limit=${limit}`);
    if (!response.ok) {
      throw new Error('Failed to fetch receiver events');
    }
    return response.json();
  }
}

export const receiversAPI = new ReceiversAPI(getAuthToken);
