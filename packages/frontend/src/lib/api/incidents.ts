import { getApiUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';
import type {
  IncidentBulkResult,
  IncidentComment,
  IncidentHistoryEntry,
  IncidentListItem,
  IncidentListResponse,
  IncidentMetricAlertDetail,
  IncidentPriority,
  IncidentSortKey,
  Tlp,
  IncidentSourceEvent,
  IncidentStatus,
  DetectionEvent,
  IncidentDetectionSummary,
  IncidentMuteEffect,
  Severity,
} from '@logtide/shared';

export type {
  IncidentBulkResult,
  IncidentListItem,
  IncidentListResponse,
  IncidentSourceEvent,
} from '@logtide/shared';

export type IncidentSource = 'sigma' | 'alert' | 'monitor' | 'manual' | 'hardware' | 'external';

export type BulkAction = 'acknowledge' | 'resolve' | 'assign' | 'reopen' | 'false_positive' | 'severity';

/** Assignee filter: `me` and `unassigned` are resolved by the server. */
export type InboxAssigneeFilter =
  | { kind: 'me' }
  | { kind: 'user'; userId: string }
  | { kind: 'unassigned' };

export interface InboxFilters {
  organizationId: string;
  projectIds?: string[];
  status?: IncidentStatus[];
  severity?: Severity[];
  source?: IncidentSource[];
  /** Omitted means anyone. */
  assignee?: InboxAssigneeFilter;
  service?: string;
  technique?: string;
  /** Sigma rule id (W10 links here). */
  ruleId?: string;
  priority?: IncidentPriority[];
  /** `none` = no label. */
  tlp?: (Tlp | 'none')[];
  /** Part of the title. */
  q?: string;
  /** Created from / until, ISO with time. */
  from?: string;
  to?: string;
  sort?: IncidentSortKey;
  order?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export interface IncidentDetail {
  incident: IncidentListItem;
  /** Names that may not be published: a TLP:RED incident is about them. */
  withheldNames?: string[];
  /** The newest ones only; `detectionSummary` counts them all. */
  detections: DetectionEvent[];
  /** For members, of an incident about a person: why there are none here, and how many it has. */
  detectionsWithheld?: { reason: string; count: number };
  detectionSummary?: IncidentDetectionSummary;
  mute?: IncidentMuteEffect | null;
  comments: IncidentComment[];
  history: IncidentHistoryEntry[];
  sourceEvents: IncidentSourceEvent[];
  /** Metric alert incidents only. */
  metricAlert: IncidentMetricAlertDetail | null;
}

export interface IncidentPatch {
  status?: IncidentStatus;
  /** null unassigns. */
  assigneeId?: string | null;
  severity?: Severity;
  title?: string;
  /** The API rejects null for the description. */
  description?: string;
  /** null goes back to the priority proposed from the severity. */
  priority?: IncidentPriority | null;
  tlp?: Tlp | null;
  caseReference?: string | null;
}

export interface IncidentBulkInput {
  organizationId: string;
  ids: string[];
  action: BulkAction;
  /** Required for assign; null unassigns. */
  assigneeId?: string | null;
  /** Required for severity. */
  severity?: Severity;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getAuthToken();
  const response = await fetch(`${getApiUrl()}${path}`, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });

  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const message =
      (body && (typeof body.error === 'string' ? body.error : body.message)) ||
      `HTTP ${response.status}`;
    const error = new Error(message) as Error & { status?: number; code?: string; body?: unknown };
    error.status = response.status;
    error.body = body;
    if (body && typeof body.code === 'string') error.code = body.code;
    throw error;
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

function buildListParams(f: InboxFilters): URLSearchParams {
  const p = new URLSearchParams({ organizationId: f.organizationId });
  for (const id of f.projectIds ?? []) p.append('projectId', id);
  for (const s of f.status ?? []) p.append('status', s);
  for (const s of f.severity ?? []) p.append('severity', s);
  for (const s of f.source ?? []) p.append('source', s);
  if (f.assignee) {
    if (f.assignee.kind === 'me') p.set('assignee', 'me');
    else if (f.assignee.kind === 'unassigned') p.set('assignee', 'unassigned');
    else p.set('assignee', f.assignee.userId);
  }
  if (f.service) p.set('service', f.service);
  if (f.technique) p.set('technique', f.technique);
  if (f.ruleId) p.set('ruleId', f.ruleId);
  for (const priority of f.priority ?? []) p.append('priority', priority);
  for (const tlp of f.tlp ?? []) p.append('tlp', tlp);
  if (f.q) p.set('q', f.q);
  if (f.from) p.set('from', f.from);
  if (f.to) p.set('to', f.to);
  if (f.sort) p.set('sort', f.sort);
  if (f.order) p.set('order', f.order);
  if (f.limit != null) p.set('limit', String(f.limit));
  if (f.offset != null) p.set('offset', String(f.offset));
  return p;
}

export const incidentsAPI = {
  list(filters: InboxFilters): Promise<IncidentListResponse> {
    return request<IncidentListResponse>(`/api/v1/incidents?${buildListParams(filters).toString()}`);
  },

  async get(id: string, organizationId: string): Promise<IncidentDetail> {
    const params = new URLSearchParams({ organizationId });
    const data = await request<Partial<IncidentDetail> & { incident: IncidentListItem }>(
      `/api/v1/incidents/${encodeURIComponent(id)}?${params.toString()}`
    );
    return {
      incident: data.incident,
      detections: data.detections ?? [],
      ...(data.withheldNames && { withheldNames: data.withheldNames }),
      ...(data.detectionsWithheld && { detectionsWithheld: data.detectionsWithheld }),
      detectionSummary: data.detectionSummary,
      mute: data.mute ?? null,
      comments: data.comments ?? [],
      history: data.history ?? [],
      sourceEvents: data.sourceEvents ?? [],
      metricAlert: data.metricAlert ?? null,
    };
  },

  update(id: string, organizationId: string, patch: IncidentPatch): Promise<IncidentListItem> {
    return request<IncidentListItem>(`/api/v1/incidents/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      // JSON.stringify keeps an explicit null, so unassigning reaches the server.
      body: JSON.stringify({ organizationId, ...patch }),
    });
  },

  bulk(input: IncidentBulkInput): Promise<IncidentBulkResult> {
    const body: Record<string, unknown> = {
      organizationId: input.organizationId,
      ids: input.ids,
      action: input.action,
    };
    if (input.assigneeId !== undefined) body.assigneeId = input.assigneeId;
    if (input.severity !== undefined) body.severity = input.severity;
    return request<IncidentBulkResult>('/api/v1/incidents/bulk', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  /** The whole filtered list as a CSV file, not only one page of it. */
  async exportCsv(filters: InboxFilters): Promise<{ csv: string; total: number }> {
    const { limit: _limit, offset: _offset, ...rest } = filters;
    const token = getAuthToken();
    const response = await fetch(`${getApiUrl()}/api/v1/incidents/export?${buildListParams(rest).toString()}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { csv: await response.text(), total: Number(response.headers.get('x-total-count') ?? 0) };
  },

  addComment(id: string, organizationId: string, comment: string): Promise<IncidentComment> {
    return request<IncidentComment>(`/api/v1/incidents/${encodeURIComponent(id)}/comments`, {
      method: 'POST',
      body: JSON.stringify({ comment, organizationId }),
    });
  },

  /** Delete stays on the legacy SIEM path (F4 keeps it). */
  async remove(id: string, organizationId: string): Promise<void> {
    const params = new URLSearchParams({ organizationId });
    await request<void>(`/api/v1/siem/incidents/${encodeURIComponent(id)}?${params.toString()}`, {
      method: 'DELETE',
    });
  },
};
