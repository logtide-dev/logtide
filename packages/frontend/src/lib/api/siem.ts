import { viewerTimeZone } from '$lib/utils/day-buckets';
import { getApiUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';
import type { AttackScope, CoverageResponse, SigmaHQTechniqueRules, TimeRangePreset } from '@logtide/shared';

export type {
  Severity,
  IncidentStatus,
  DetectionEvent,
  Incident,
  IncidentComment,
  IncidentHistoryEntry,
  TopThreat,
  TimelineBucket,
  AffectedService,
  SeverityDistribution,
  MitreHeatmapCell,
  DashboardStats,
  DashboardFilters,
  IncidentFilters,
  IpReputationData,
  GeoIpData,
  PackCategory,
} from '@logtide/shared';

import type {
  Severity,
  IncidentStatus,
  DetectionEvent,
  Incident,
  IncidentComment,
  IncidentHistoryEntry,
  DashboardStats,
  IncidentFilters,
  IpReputationData,
  GeoIpData,
  PackCategory,
} from '@logtide/shared';

export interface CreateIncidentParams {
  organizationId: string;
  projectId?: string;
  title: string;
  description?: string;
  severity: Severity;
  status?: IncidentStatus;
  assigneeId?: string;
  traceId?: string;
  detectionEventIds?: string[];
}

export interface UpdateIncidentParams {
  organizationId: string;
  title?: string;
  description?: string;
  severity?: Severity;
  status?: IncidentStatus;
  assigneeId?: string;
}

/** What a security view asks about time: a preset, or two instants chosen by hand. */
export type SecurityWindow = { timeRange: TimeRangePreset } | { from: string; to: string };

export async function getDashboardStats(params: {
  organizationId: string;
  projectId?: string;
  window: SecurityWindow;
  severity?: Severity[];
}): Promise<DashboardStats> {
  const token = getAuthToken();
  const searchParams = new URLSearchParams({
    organizationId: params.organizationId,
    ...params.window,
    timezone: viewerTimeZone(),
  });

  if (params.projectId) {
    searchParams.append('projectId', params.projectId);
  }

  if (params.severity) {
    params.severity.forEach((s) => searchParams.append('severity', s));
  }

  const response = await fetch(`${getApiUrl()}/api/v1/siem/dashboard?${searchParams}`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to get dashboard stats');
  }

  return response.json();
}

export async function createIncident(params: CreateIncidentParams): Promise<Incident> {
  const token = getAuthToken();

  const response = await fetch(`${getApiUrl()}/api/v1/siem/incidents`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(params),
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to create incident');
  }

  return response.json();
}

export async function listIncidents(filters: IncidentFilters): Promise<{ incidents: Incident[]; total: number }> {
  const token = getAuthToken();
  const searchParams = new URLSearchParams({
    organizationId: filters.organizationId,
  });

  if (filters.projectId) {
    searchParams.append('projectId', filters.projectId);
  }

  if (filters.status) {
    const statuses = Array.isArray(filters.status) ? filters.status : [filters.status];
    statuses.forEach((s) => searchParams.append('status', s));
  }

  if (filters.severity) {
    const severities = Array.isArray(filters.severity) ? filters.severity : [filters.severity];
    severities.forEach((s) => searchParams.append('severity', s));
  }

  if (filters.assigneeId) {
    searchParams.append('assigneeId', filters.assigneeId);
  }

  if (filters.service) {
    searchParams.append('service', filters.service);
  }

  if (filters.technique) {
    searchParams.append('technique', filters.technique);
  }

  if (filters.limit) {
    searchParams.append('limit', filters.limit.toString());
  }

  if (filters.offset != null) {
    searchParams.append('offset', filters.offset.toString());
  }

  const response = await fetch(`${getApiUrl()}/api/v1/siem/incidents?${searchParams}`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to list incidents');
  }

  return response.json();
}

export async function getIncident(
  incidentId: string,
  organizationId: string
): Promise<{
  incident: Incident;
  detections: DetectionEvent[];
  comments: IncidentComment[];
  history: IncidentHistoryEntry[];
}> {
  const token = getAuthToken();
  const searchParams = new URLSearchParams({ organizationId });

  const response = await fetch(
    `${getApiUrl()}/api/v1/siem/incidents/${incidentId}?${searchParams}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }
  );

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to get incident');
  }

  return response.json();
}

export async function updateIncident(
  incidentId: string,
  params: UpdateIncidentParams
): Promise<Incident> {
  const token = getAuthToken();

  const response = await fetch(`${getApiUrl()}/api/v1/siem/incidents/${incidentId}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(params),
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to update incident');
  }

  return response.json();
}

export async function deleteIncident(incidentId: string, organizationId: string): Promise<void> {
  const token = getAuthToken();
  const searchParams = new URLSearchParams({ organizationId });

  const response = await fetch(
    `${getApiUrl()}/api/v1/siem/incidents/${incidentId}?${searchParams}`,
    {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }
  );

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to delete incident');
  }
}

export async function addIncidentComment(
  incidentId: string,
  organizationId: string,
  comment: string
): Promise<IncidentComment> {
  const token = getAuthToken();

  const response = await fetch(`${getApiUrl()}/api/v1/siem/incidents/${incidentId}/comments`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ comment, organizationId }),
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to add comment');
  }

  return response.json();
}

export async function checkIpReputation(ip: string): Promise<IpReputationData> {
  const token = getAuthToken();

  const response = await fetch(`${getApiUrl()}/api/v1/siem/enrichment/ip-reputation`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ ip }),
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to check IP reputation');
  }

  return response.json();
}

export async function getGeoIpData(ip: string): Promise<GeoIpData> {
  const token = getAuthToken();

  const response = await fetch(`${getApiUrl()}/api/v1/siem/enrichment/geoip`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ ip }),
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to get GeoIP data');
  }

  return response.json();
}

export async function getEnrichmentStatus(): Promise<{
  ipReputation: boolean;
  geoIp: boolean;
}> {
  const token = getAuthToken();

  const response = await fetch(`${getApiUrl()}/api/v1/siem/enrichment/status`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to get enrichment status');
  }

  return response.json();
}

export async function getRecentDetections(params: {
  organizationId: string;
  projectId?: string;
  category?: PackCategory | PackCategory[];
  /** A technique, its sub-techniques and old identifiers included. */
  technique?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}): Promise<{ detections: DetectionEvent[] }> {
  const token = getAuthToken();
  const searchParams = new URLSearchParams({
    organizationId: params.organizationId,
  });

  if (params.projectId) {
    searchParams.append('projectId', params.projectId);
  }
  if (params.technique) searchParams.append('technique', params.technique);
  if (params.from) searchParams.append('from', params.from);
  if (params.to) searchParams.append('to', params.to);
  if (params.category) {
    const categories = Array.isArray(params.category) ? params.category : [params.category];
    categories.forEach((c) => searchParams.append('category', c));
  }
  if (params.limit) {
    searchParams.append('limit', params.limit.toString());
  }
  if (params.offset) {
    searchParams.append('offset', params.offset.toString());
  }

  const response = await fetch(`${getApiUrl()}/api/v1/siem/detections?${searchParams}`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to get recent detections');
  }

  return response.json();
}

export interface CoverageParams {
  organizationId: string;
  projectId?: string;
  window: SecurityWindow;
}

async function coverageRequest(path: string, params: CoverageParams): Promise<Response> {
  const search = new URLSearchParams({ organizationId: params.organizationId, ...params.window });
  if (params.projectId) search.append('projectId', params.projectId);

  const response = await fetch(`${getApiUrl()}${path}?${search}`, {
    headers: { Authorization: `Bearer ${getAuthToken()}` },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || 'Failed to get the coverage');
  }
  return response;
}

export async function getCoverage(params: CoverageParams): Promise<CoverageResponse> {
  return (await coverageRequest('/api/v1/siem/coverage', params)).json();
}

/** The layer file for MITRE ATT&CK Navigator. */
export async function getNavigatorLayer(params: CoverageParams): Promise<Blob> {
  return (await coverageRequest('/api/v1/siem/coverage/navigator', params)).blob();
}

/** What SigmaHQ has for one technique. */
export async function getSigmaHQForTechnique(organizationId: string, technique: string): Promise<SigmaHQTechniqueRules> {
  const search = new URLSearchParams({ organizationId, technique });
  const response = await fetch(`${getApiUrl()}/api/v1/siem/coverage/sigmahq?${search}`, {
    headers: { Authorization: `Bearer ${getAuthToken()}` },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || 'Could not load the SigmaHQ rules');
  }
  return response.json();
}

export async function setAttackScope(organizationId: string, scope: AttackScope): Promise<void> {
  const response = await fetch(`${getApiUrl()}/api/v1/siem/coverage/scope`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${getAuthToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ organizationId, ...scope }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || 'Could not save the scope');
  }
}
