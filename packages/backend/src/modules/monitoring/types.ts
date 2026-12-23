import type { MonitorType, MonitorStatusValue, MonitorHttpConfig } from '../../database/types.js';
import type { Severity } from '@logtide/shared';

export type { MonitorType, MonitorStatusValue, MonitorHttpConfig };

export type ErrorCode =
  | 'timeout'
  | 'dns_error'
  | 'connection_refused'
  | 'ssl_error'
  | 'http_error'
  | 'text_not_in_first_10mb'
  | 'no_heartbeat'
  | 'blocked'
  | 'cert_expiring'
  | 'cert_expired'
  | 'dns_mismatch'
  | 'dns_no_records'
  | 'domain_expired'
  | 'unexpected';

// Alias for the database JSONB shape - single source of truth in database/types.ts
export type HttpConfig = MonitorHttpConfig;

export interface CheckResult {
  status: 'up' | 'down';
  responseTimeMs: number | null;
  statusCode: number | null;
  errorCode: ErrorCode | null;
  /** Last-check facts (ssl certificate, dns records), stored in monitor_status.detail. */
  detail?: Record<string, unknown>;
}

export interface SslCheckConfig {
  /** Down when fewer than this many days remain on the certificate. */
  warnDays: number;
}

export type DnsRecordType = 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT';

export interface DnsCheckConfig {
  recordType: DnsRecordType;
  expectedValue?: string;
}

export interface DomainCheckConfig {
  /** Days before the expiry at which a notice goes out. */
  warningDays: number;
  /** Days before the expiry at which an incident opens. */
  criticalDays: number;
  /** YYYY-MM-DD, used where the registry publishes no expiry. */
  manualExpiresAt?: string;
}

export interface Monitor {
  id: string;
  organizationId: string;
  projectId: string;
  name: string;
  type: MonitorType;
  target: string | null;
  intervalSeconds: number;
  timeoutSeconds: number;
  gracePeriodSeconds: number | null;
  failureThreshold: number;
  autoResolve: boolean;
  enabled: boolean;
  httpConfig: HttpConfig | null;
  severity: Severity;
  displayName: string | null;
  groupName: string | null;
  displayOrder: number;
  /** false keeps the monitor off the public status page (it is still checked). */
  showOnStatusPage: boolean;
  checkConfig: SslCheckConfig | DnsCheckConfig | DomainCheckConfig | null;
  status?: MonitorCurrentStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface MonitorCurrentStatus {
  monitorId: string;
  status: MonitorStatusValue;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  lastCheckedAt: Date | null;
  lastStatusChangeAt: Date | null;
  responseTimeMs: number | null;
  lastErrorCode: string | null;
  incidentId: string | null;
  /** Last-check facts: ssl certificate or dns records. Null when the last check had none. */
  detail: Record<string, unknown> | null;
  updatedAt: Date;
}

export interface MonitorResult {
  time: Date;
  id: string;
  monitorId: string;
  status: 'up' | 'down';
  responseTimeMs: number | null;
  statusCode: number | null;
  errorCode: string | null;
  isHeartbeat: boolean;
}

export interface UptimeBucket {
  bucket: Date;
  monitorId: string;
  totalChecks: number;
  successfulChecks: number;
  uptimePct: number;
}

export interface CreateMonitorInput {
  organizationId: string;
  projectId: string;
  name: string;
  type: MonitorType;
  target?: string | null;
  intervalSeconds?: number;
  timeoutSeconds?: number;
  gracePeriodSeconds?: number | null;
  failureThreshold?: number;
  autoResolve?: boolean;
  enabled?: boolean;
  httpConfig?: HttpConfig | null;
  severity?: string;
  displayName?: string | null;
  groupName?: string | null;
  displayOrder?: number;
  showOnStatusPage?: boolean;
  checkConfig?: SslCheckConfig | DnsCheckConfig | DomainCheckConfig | null;
}

export interface UpdateMonitorInput {
  name?: string;
  target?: string | null;
  intervalSeconds?: number;
  timeoutSeconds?: number;
  gracePeriodSeconds?: number | null;
  failureThreshold?: number;
  autoResolve?: boolean;
  enabled?: boolean;
  httpConfig?: HttpConfig | null;
  severity?: string;
  displayName?: string | null;
  groupName?: string | null;
  displayOrder?: number;
  showOnStatusPage?: boolean;
  checkConfig?: SslCheckConfig | DnsCheckConfig | DomainCheckConfig | null;
}

export interface PublicMonitorStatus {
  name: string;
  /** Only present when the project enabled show_monitor_types. */
  type?: MonitorType;
  groupName: string | null;
  status: MonitorStatusValue;
  uptimeHistory: { bucket: string; uptimePct: number; totalChecks: number }[];
  /** false for monitors without an uptime (domain expiry). */
  hasUptime?: false;
}

export interface PublicStatusIncident {
  id: string;
  title: string;
  status: string;
  severity: string;
  createdAt: string;
  resolvedAt: string | null;
  updates: { id: string; status: string; message: string; createdAt: string }[];
  /** Public names of the affected components. */
  affectedComponents: string[];
}

export interface PublicMaintenance {
  id: string;
  title: string;
  description: string | null;
  status: string;
  scheduledStart: string;
  scheduledEnd: string;
  affectedComponents: string[];
}

export interface PublicStatusPage {
  projectName: string;
  projectSlug: string;
  title: string | null;
  description: string | null;
  logoUrl: string | null;
  accentColor: string | null;
  showMonitorTypes: boolean;
  subscriptionsEnabled: boolean;
  historyDays: number;
  overallStatus: 'operational' | 'degraded' | 'outage' | 'incident' | 'maintenance' | 'unknown';
  monitors: PublicMonitorStatus[];
  activeIncidents: PublicStatusIncident[];
  recentIncidents: PublicStatusIncident[];
  activeMaintenances: PublicMaintenance[];
  upcomingMaintenances: PublicMaintenance[];
  lastUpdated: string;
}
