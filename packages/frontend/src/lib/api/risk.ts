/** Risk score of entities: addresses, hosts and, when an owner turns it on, users. */
import type { DetectionSourceKind, IncidentStatus, Severity } from '@logtide/shared';
import { securityRequest } from './security-request';

export type EntityType = 'ip' | 'host' | 'user';

export interface RiskSettings {
  entitiesEnabled: boolean;
  entitiesCountingFrom: string | null;
  usersEnabled: boolean;
  usersCountingFrom: string | null;
  canChangeEntities: boolean;
  canChangeUsers: boolean;
  canSeeUsers: boolean;
}

export interface EntitySummary {
  projectId: string | null;
  type: EntityType;
  value: string;
  score: number;
  previousScore: number;
  threshold: number;
  excluded: boolean;
  tactics: string[];
  detections: number;
  lastDetectionAt: string;
  incidentId: string | null;
}

export interface EntityDetail {
  projectId: string | null;
  type: EntityType;
  value: string;
  score: number;
  previousScore: number;
  threshold: number;
  excluded: boolean;
  multiplier: number;
  tactics: string[];
  countingFrom: string;
  /** Only the newest detections could be read: the score is not exact. */
  partial?: boolean;
  /** Points that sit in open incidents about somebody else. */
  pointsElsewhere?: number;
  contributions: Array<{
    detectionId: string;
    ruleId: string;
    sourceKind: DetectionSourceKind;
    ruleTitle: string;
    service: string;
    severity: Severity;
    at: string;
    repeat: number;
    points: number;
    incidentId: string | null;
  }>;
  otherContributions: number;
  otherPoints: number;
  history: Array<{ at: string; score: number }>;
  resets: Array<{ at: string; by: string | null; reason: string | null }>;
  incidents: Array<{ id: string; title: string; status: IncidentStatus }>;
}

export interface EntityGroupInput {
  name: string;
  entityType: EntityType;
  members: string[];
  threshold: number | null;
  excluded: boolean;
}

export type EntityGroup = EntityGroupInput & { id: string };

export interface EntityQuery {
  organizationId: string;
  projectId?: string;
  type?: EntityType;
  search?: string;
  includeExcluded?: boolean;
  limit: number;
  offset: number;
}

export interface EntityRef {
  organizationId: string;
  projectId: string | null;
  type: EntityType;
  value: string;
}

export const riskAPI = {
  settings(organizationId: string): Promise<RiskSettings> {
    return securityRequest('GET', 'risk/settings', { query: { organizationId } });
  },
  saveSettings(
    organizationId: string,
    change: { entitiesEnabled?: boolean; usersEnabled?: boolean },
  ): Promise<RiskSettings> {
    return securityRequest('PUT', 'risk/settings', { body: { organizationId, ...change } });
  },
  /** `truncated`: the busiest organizations are scored on their newest detections only. */
  entities(query: EntityQuery): Promise<{ entities: EntitySummary[]; total: number; truncated: boolean; readFrom?: string | null }> {
    const { includeExcluded, ...rest } = query;
    return securityRequest('GET', 'risk/entities', {
      query: { ...rest, includeExcluded: includeExcluded ? 'true' : undefined },
    });
  },
  async entity(ref: EntityRef): Promise<EntityDetail> {
    const { projectId, ...rest } = ref;
    // The most the server gives: the page groups them by rule, and what is missing is only a sum.
    const query = { ...rest, projectId: projectId ?? undefined, limit: 1000 };
    return (await securityRequest<{ entity: EntityDetail }>('GET', 'risk/entity', { query })).entity;
  },
  reset(ref: EntityRef, reason: string): Promise<unknown> {
    const { projectId, ...rest } = ref;
    return securityRequest('POST', 'risk/reset', {
      body: { ...rest, ...(projectId ? { projectId } : {}), reason },
    });
  },
  async groups(organizationId: string): Promise<EntityGroup[]> {
    return (await securityRequest<{ groups: EntityGroup[] }>('GET', 'risk/groups', { query: { organizationId } }))
      .groups;
  },
  createGroup(organizationId: string, group: EntityGroupInput): Promise<unknown> {
    return securityRequest('POST', 'risk/groups', { body: { organizationId, ...group } });
  },
  updateGroup(organizationId: string, id: string, group: EntityGroupInput): Promise<unknown> {
    return securityRequest('PUT', `risk/groups/${id}`, { body: { organizationId, ...group } });
  },
  deleteGroup(organizationId: string, id: string): Promise<unknown> {
    return securityRequest('DELETE', `risk/groups/${id}`, { query: { organizationId } });
  },
};
