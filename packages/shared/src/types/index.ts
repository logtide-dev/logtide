// Re-export all constants and their derived types
export * from '../constants/index.js';

// Re-export exception types
export * from './exception.js';

// Re-export SIEM types
export * from './siem.js';

// Re-export detection pack types
export * from './detection-pack.js';

// Re-export notification channel types
export * from './notification-channel.js';
export * from './notification-routing.js';

// Re-export project health types
export * from './project-health.js';

// Re-export hardware health types
export * from './hardware.js';

// Re-export webhook delivery types
export * from './webhook-delivery.js';

// Re-export digest section catalog
export * from './digest.js';

// Re-export custom dashboard types
export * from './dashboard.js';
export * from './dashboard-migrations.js';
export * from './time-range.js';

// Re-export metric alert rule types (1.8)
export * from './metric-alert.js';

// Re-export span alert rule types (1.9)
export * from './span-alert.js';

// Re-export schema types
export type { LogInput, IngestRequest, AlertRuleInput } from '../schemas/index.js';
export type { MetadataFilter, MetadataFilterInput, MetadataFilterOp } from '../schemas/metadata-filter.js';

// User types
export interface User {
  id: string;
  email: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
  lastLogin?: Date;
}

// Organization types
import type { OrgRole, LogLevel, ApiKeyType } from '../constants/index.js';

export interface Organization {
  id: string;
  name: string;
  slug: string;
  description?: string;
  ownerId: string;
  retentionDays: number; // 1-365 days, default 90
  createdAt: Date;
  updatedAt: Date;
}

export interface OrganizationMember {
  id: string;
  organizationId: string;
  userId: string;
  role: OrgRole;
  createdAt: Date;
}

export interface OrganizationMemberWithUser extends OrganizationMember {
  user: {
    id: string;
    name: string;
    email: string;
  };
}

export interface OrganizationWithRole extends Organization {
  role: OrgRole;
  memberCount?: number;
}

// Invitation types
export interface OrganizationInvitation {
  id: string;
  organizationId: string;
  email: string;
  role: OrgRole;
  /** null once the inviter deleted the account; the invitation stays valid. */
  invitedBy: string | null;
  expiresAt: Date;
  acceptedAt?: Date;
  createdAt: Date;
}

export interface PendingInvitation {
  id: string;
  email: string;
  role: OrgRole;
  /** null once the inviter deleted the account; the invitation stays valid. */
  invitedBy: string | null;
  inviterName: string | null;
  expiresAt: Date;
  createdAt: Date;
}

// Permission helper
export function canManageMembers(role: OrgRole): boolean {
  return role === 'owner' || role === 'admin';
}

// Project types
export type StatusPageVisibility = 'disabled' | 'public' | 'password' | 'members_only';

export interface Project {
  id: string;
  organizationId: string;
  name: string;
  description?: string;
  slug: string;
  statusPageVisibility: StatusPageVisibility;
  /** True when a status page password is stored (the hash itself is never returned); servers before 1.9.3 leave it out. */
  statusPagePasswordSet?: boolean;
  /** Percent of the traces stored at ingest, 0.1 to 100; servers before 1.9 leave it out. */
  traceSampleRate?: number;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date | null;
}

// Log types
export interface Log {
  time: Date;
  service: string;
  level: LogLevel;
  message: string;
  metadata?: Record<string, unknown>;
  trace_id?: string;
}

export interface ApiKey {
  id: string;
  name: string;
  key_hash: string;
  type: ApiKeyType;
  allowed_origins: string[] | null;
  created_at: Date;
  last_used?: Date;
  revoked: boolean;
}

export interface AlertRule {
  id: string;
  name: string;
  enabled: boolean;
  service?: string;
  level: LogLevel[];
  threshold: number;
  time_window: number;
  email_recipients: string[];
  webhook_url?: string;
  created_at: Date;
  updated_at: Date;
}

// Re-export incident types (1.6 F4)
export * from './incident.js';

// Re-export sigma rule management types (1.6 W10)
export * from './sigma-rules.js';

// Re-export sigma rule source types (repositories, SigmaHQ, synchronizations)
export * from './sigma-sources.js';

// Re-export access token types (MCP endpoint)
export * from './access-token.js';

// Re-export ATT&CK coverage types
export * from './coverage.js';

// Re-export compliance tag types
export * from './compliance.js';
