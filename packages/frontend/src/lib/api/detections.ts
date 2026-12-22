import { getApiUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';
import type {
  DetectionEvent,
  DetectionGroup,
  DetectionGroupRef,
  DetectionSourceFilter,
  DetectionSourceKind,
  ExceptionCondition,
  ExceptionEstimate,
  FalsePositiveProposal,
  IncidentListItem,
  PackCategory,
  Severity,
} from '@logtide/shared';

/** Carries what the server says besides the message: the incidents in the way. */
export class DetectionApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly body: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'DetectionApiError';
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getAuthToken();
  const response = await fetch(`${getApiUrl()}${path}`, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) ?? {};
    const message =
      (typeof body.error === 'string' ? body.error : body.message) || `HTTP ${response.status}`;
    throw new DetectionApiError(message, response.status, body.code, body);
  }
  return (await response.json()) as T;
}

const post = <T>(path: string, body: unknown) =>
  request<T>(path, { method: 'POST', body: JSON.stringify(body) });

export interface DetectionQuery {
  organizationId: string;
  projectIds?: string[];
  ruleIds?: string[];
  sources?: DetectionSourceFilter[];
  severity?: Severity[];
  category?: PackCategory[];
  service?: string;
  entityType?: 'ip' | 'user' | 'host' | 'service';
  entityValue?: string;
  withoutIncident?: boolean;
  /** Only what rules and detectors in test found. */
  test?: boolean;
  from?: string;
  to?: string;
  /** A detection: only those of its row of the grouped list. */
  like?: string;
  limit: number;
  offset: number;
}

function params(q: DetectionQuery): string {
  const p = new URLSearchParams({ organizationId: q.organizationId });
  for (const id of q.projectIds ?? []) p.append('projectId', id);
  for (const id of q.ruleIds ?? []) p.append('ruleId', id);
  for (const s of q.sources ?? []) p.append('source', s);
  for (const s of q.severity ?? []) p.append('severity', s);
  for (const c of q.category ?? []) p.append('category', c);
  if (q.service) p.set('service', q.service);
  if (q.entityType && q.entityValue) {
    p.set('entityType', q.entityType);
    p.set('entityValue', q.entityValue);
  }
  if (q.withoutIncident) p.set('withoutIncident', 'true');
  if (q.test) p.set('test', 'true');
  if (q.from) p.set('from', q.from);
  if (q.to) p.set('to', q.to);
  if (q.like) p.set('like', q.like);
  p.set('limit', String(q.limit));
  p.set('offset', String(q.offset));
  return p.toString();
}

/** What an action on detections applies to. */
export interface DetectionSelection {
  detectionEventIds?: string[];
  detectionGroups?: DetectionGroupRef[];
  /** Take detections out of the open incidents they are in. */
  move?: boolean;
}

export interface NewIncident extends DetectionSelection {
  organizationId: string;
  title?: string;
  description?: string;
  severity?: Severity;
}

export interface FalsePositiveExceptionInput {
  ruleId: string;
  conditions: ExceptionCondition[];
  reason?: string;
  /** Null: never. */
  expiresAt: string | null;
}

const incident = (id: string) => `/api/v1/incidents/${encodeURIComponent(id)}`;

export const detectionsAPI = {
  groups(q: DetectionQuery): Promise<{ groups: DetectionGroup[]; total: number }> {
    return request(`/api/v1/siem/detections/groups?${params(q)}`);
  },

  /** The name of what made detections; a 404 when the organization does not have it. */
  source(organizationId: string, id: string): Promise<{ kind: DetectionSourceKind; title: string }> {
    const p = new URLSearchParams({ organizationId });
    return request(`/api/v1/siem/detection-sources/${encodeURIComponent(id)}?${p.toString()}`);
  },

  list(q: DetectionQuery): Promise<{ detections: DetectionEvent[]; total: number }> {
    return request(`/api/v1/siem/detections?${params(q)}`);
  },

  ofIncident(
    incidentId: string,
    q: { organizationId: string; ruleId?: string; to?: string; limit: number; offset: number }
  ): Promise<{ detections: DetectionEvent[]; total: number }> {
    const p = new URLSearchParams({
      organizationId: q.organizationId,
      limit: String(q.limit),
      offset: String(q.offset),
    });
    if (q.ruleId) p.set('ruleId', q.ruleId);
    if (q.to) p.set('to', q.to);
    return request(`${incident(incidentId)}/detections?${p.toString()}`);
  },

  createIncident(input: NewIncident): Promise<IncidentListItem> {
    return post('/api/v1/incidents', input);
  },

  addToIncident(
    incidentId: string,
    organizationId: string,
    selection: DetectionSelection
  ): Promise<{ added: number; incident: IncidentListItem }> {
    return post(`${incident(incidentId)}/detections`, { organizationId, ...selection });
  },

  merge(
    incidentId: string,
    organizationId: string,
    otherIncidentId: string
  ): Promise<{ incident: IncidentListItem; absorbedIncidentId: string }> {
    return post(`${incident(incidentId)}/merge`, { organizationId, otherIncidentId });
  },

  proposals(incidentId: string, organizationId: string): Promise<{ proposals: FalsePositiveProposal[] }> {
    const p = new URLSearchParams({ organizationId });
    return request(`${incident(incidentId)}/false-positive?${p.toString()}`);
  },

  estimate(organizationId: string, ruleId: string, conditions: ExceptionCondition[]): Promise<ExceptionEstimate> {
    return post('/api/v1/siem/exceptions/estimate', { organizationId, ruleId, conditions });
  },

  markFalsePositive(
    incidentId: string,
    organizationId: string,
    exceptions: FalsePositiveExceptionInput[]
  ): Promise<{ incident: IncidentListItem; exceptions: unknown[] }> {
    return post(`${incident(incidentId)}/false-positive`, { organizationId, exceptions });
  },
};
