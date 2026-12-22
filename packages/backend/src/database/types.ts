import type { ColumnType } from 'kysely';
import type { PriceTier } from '../modules/ai-prices/catalog.js';
import type { AlertNotice } from '../modules/alerts/pending-notices.js';
import type {
  LogLevel,
  MetricAlertConfig,
  SpanAlertConfig,
  MetricAlertInstancePayload,
  OrgRole,
  SpanKind,
  SpanStatusCode,
  AuthProviderType,
  NotificationType,
  SigmaLevel,
  SigmaReadinessState,
  Severity,
  IncidentStatus,
  ExceptionLanguage,
  ErrorGroupStatus,
  NotificationChannelType,
  NotificationEventType,
  ChannelConfig,
  PackCategory,
  ApiKeyType,
  PanelInstance,
  DashboardVariable,
  MetadataFilter,
  DigestSections,
} from '@logtide/shared';

// Re-export types for backward compatibility (modules importing from database/types)
export type {
  LogLevel,
  OrgRole,
  SpanKind,
  SpanStatusCode,
  AuthProviderType,
  NotificationType,
  SigmaLevel,
  Severity,
  IncidentStatus,
  ExceptionLanguage,
  ErrorGroupStatus,
  NotificationChannelType,
  NotificationEventType,
  ChannelConfig,
  PackCategory,
  ApiKeyType,
} from '@logtide/shared';

export type Generated<T> = T extends ColumnType<infer S, infer I, infer U>
  ? ColumnType<S, I | undefined, U>
  : ColumnType<T, T | undefined, T>;

export type Timestamp = ColumnType<Date, Date | string, Date | string>;

export interface LogsTable {
  id: Generated<string>;
  time: Timestamp;
  project_id: string | null;
  service: string;
  level: LogLevel;
  message: string;
  metadata: ColumnType<
    Record<string, unknown> | null,
    Record<string, unknown> | null,
    Record<string, unknown> | null
  >;
  trace_id: string | null;
  span_id: string | null;
  session_id: string | null;
  created_at: Generated<Timestamp>;
}

export interface MeteringEventsTable {
  time: Generated<Timestamp>;
  organization_id: string;
  project_id: string | null;
  type: string;
  quantity: number;
  metadata: ColumnType<
    Record<string, unknown> | null,
    Record<string, unknown> | null,
    Record<string, unknown> | null
  >;
}

// Per-organization feature entitlements (#214)
export interface OrganizationEntitlementsTable {
  organization_id: string;
  capability: string;
  enabled: boolean | null;
  /** BIGINT (migration 059): selected as a string by the pg driver, written as a number. */
  limit_value: ColumnType<string | null, number | null, number | null>;
  updated_at: Generated<Timestamp>;
}

export interface UsersTable {
  id: Generated<string>;
  email: string;
  password_hash: string | null; // Nullable: OIDC/LDAP users may not have local passwords
  name: string;
  is_admin: Generated<boolean>;
  disabled: Generated<boolean>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
  last_login: Timestamp | null;
  // NULL = unverified. Defaults to NOW(); only enforced when REQUIRE_EMAIL_VERIFICATION=true.
  email_verified_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  // Terms/Privacy acceptance (migration 061). NULL = never accepted. Only read
  // when the LOGTIDE_TERMS_* hosting seam is configured.
  terms_accepted_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  terms_version: ColumnType<string | null, string | null | undefined, string | null>;
  // Per-user organization limits (migration 080). NULL = instance setting,
  // -1 = unlimited, n >= 0 = this user's limit. See organizations/user-limits.ts.
  max_organizations: ColumnType<number | null, number | null | undefined, number | null>;
  max_organization_creations_per_month: ColumnType<number | null, number | null | undefined, number | null>;
  // Display preferences (migration 112). NULL = never chosen.
  time_zone: ColumnType<string | null, string | null | undefined, string | null>;
  hour12: ColumnType<boolean | null, boolean | null | undefined, boolean | null>;
  theme: ColumnType<'light' | 'dark' | 'system' | null, 'light' | 'dark' | 'system' | null | undefined, 'light' | 'dark' | 'system' | null>;
}

export interface EmailVerificationTokensTable {
  id: Generated<string>;
  user_id: string;
  token_hash: string;
  expires_at: Timestamp;
  used_at: Timestamp | null;
  created_at: Generated<Timestamp>;
}

export interface PasswordResetTokensTable {
  id: Generated<string>;
  user_id: string;
  token_hash: string;
  expires_at: Timestamp;
  used_at: Timestamp | null;
  created_at: Generated<Timestamp>;
}

export interface OrganizationCreationLogTable {
  id: Generated<string>;
  user_id: string;
  organization_id: string | null;
  created_at: Generated<Timestamp>;
}

export interface SessionsTable {
  id: Generated<string>;
  user_id: string;
  token: string;
  expires_at: Timestamp;
  created_at: Generated<Timestamp>;
}

export interface StreamTicketsTable {
  ticket: string;
  user_id: string;
  expires_at: Timestamp;
  created_at: Generated<Timestamp>;
}

export interface OrganizationsTable {
  id: Generated<string>;
  name: string;
  slug: string;
  description: string | null;
  // null only once the owner deleted the account (migration 099); the
  // organization is then deleted too and waits for the purge.
  owner_id: ColumnType<string | null, string, string>;
  retention_days: Generated<number>; // 1-365 days, default 90
  audit_retention_days: number | null;
  // Set when the organization is deleted; the purge worker removes the row (migration 098).
  deleted_at: Generated<Timestamp | null>;
  /** Proxy and NAT addresses that never identify an attacker (migration 107). */
  siem_proxy_ips: Generated<string[] | null>;
  /** Platforms and tactics counted in the ATT&CK coverage (migration 108); null = the defaults. */
  attack_scope: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
  siem_summary_at: Generated<Timestamp | null>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface OrganizationMembersTable {
  id: Generated<string>;
  organization_id: string;
  user_id: string;
  role: OrgRole;
  created_at: Generated<Timestamp>;
}

export interface OrganizationInvitationsTable {
  id: Generated<string>;
  organization_id: string;
  email: string;
  role: OrgRole;
  token: string;
  // null once the inviter deleted the account: the invitation stays valid (migration 101).
  invited_by: ColumnType<string | null, string, string>;
  expires_at: Timestamp;
  accepted_at: Timestamp | null;
  created_at: Generated<Timestamp>;
}

export type StatusPageVisibility = 'disabled' | 'public' | 'password' | 'members_only';

export interface ProjectsTable {
  id: Generated<string>;
  organization_id: string;
  // Who created the project; null once that account is deleted (migration 099).
  user_id: ColumnType<string | null, string, string>;
  name: string;
  slug: string;
  description: string | null;
  status_page_visibility: Generated<StatusPageVisibility>;
  status_page_password_hash: string | null;
  has_logs_at: Timestamp | null;
  has_traces_at: Timestamp | null;
  has_metrics_at: Timestamp | null;
  // Percent of the traces stored at ingest (migration 091); pg returns NUMERIC as text.
  trace_sample_rate: ColumnType<string, number | undefined, number>;
  deleted_at: Generated<Timestamp | null>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface ApiKeysTable {
  id: Generated<string>;
  project_id: string;
  name: string;
  key_hash: string;
  type: Generated<ApiKeyType>;
  allowed_origins: string[] | null;
  created_at: Generated<Timestamp>;
  last_used: Timestamp | null;
  revoked: Generated<boolean>;
  // First 9 chars of the key (migration 071). NULL for keys created before 1.6.
  key_prefix: ColumnType<string | null, string | null | undefined, string | null>;
}

export interface AccessTokensTable {
  id: Generated<string>;
  name: string;
  token_hash: string;
  token_prefix: string;
  owner_type: 'organization' | 'user';
  organization_id: string | null;
  user_id: string | null;
  created_by: string | null;
  scopes: string[];
  write_scopes: Generated<string[]>;
  all_projects: Generated<boolean>;
  expires_at: Timestamp | null;
  last_used_at: Timestamp | null;
  revoked_at: Timestamp | null;
  created_at: Generated<Timestamp>;
}

export interface AccessTokenProjectsTable {
  token_id: string;
  project_id: string;
}

export type AlertType = 'threshold' | 'rate_of_change' | 'metric' | 'span';
export type BaselineType = 'same_time_yesterday' | 'same_day_last_week' | 'rolling_7d_avg' | 'percentile_p95';

export interface BaselineMetadata {
  baseline_value: number;
  current_value: number;
  deviation_ratio: number;
  baseline_type: BaselineType;
  evaluation_time: string;
}

export interface AlertRulesTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  name: string;
  enabled: Generated<boolean>;
  service: string | null;
  level: LogLevel[];
  threshold: number;
  time_window: number;
  alert_type: Generated<AlertType>;
  baseline_type: BaselineType | null;
  deviation_multiplier: number | null;
  min_baseline_value: number | null;
  cooldown_minutes: number | null;
  sustained_minutes: number | null;
  email_recipients: string[];
  webhook_url: string | null;
  metadata: ColumnType<
    Record<string, unknown> | null,
    Record<string, unknown> | null,
    Record<string, unknown> | null
  >;
  metadata_filters: ColumnType<
    MetadataFilter[],
    MetadataFilter[] | null,
    MetadataFilter[] | null
  >;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface AlertHistoryTable {
  id: Generated<string>;
  rule_id: string;
  triggered_at: Timestamp;
  log_count: number;
  baseline_metadata: ColumnType<BaselineMetadata | null, BaselineMetadata | null, BaselineMetadata | null>;
  notified: Generated<boolean>;
  error: string | null;
}

export interface NotificationsTable {
  id: Generated<string>;
  user_id: string;
  type: NotificationType;
  title: string;
  message: string;
  read: Generated<boolean>;
  organization_id: string | null;
  project_id: string | null;
  metadata: ColumnType<
    Record<string, unknown> | null,
    Record<string, unknown> | null,
    Record<string, unknown> | null
  >;
  created_at: Generated<Timestamp>;
}

export interface SigmaRulesTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  sigma_id: string | null;
  title: string;
  description: string | null;
  author: string | null;
  date: Timestamp | null;
  level: string | null;
  status: string | null;
  logsource: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  detection: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  email_recipients: string[];
  webhook_url: string | null;
  alert_rule_id: string | null;
  conversion_status: string | null;
  conversion_notes: string | null;
  /** True only in production; a trigger keeps it in step with `state` (migration 108). */
  enabled: Generated<boolean>;
  // Phase 3: SigmaHQ integration fields
  tags: string[] | null;
  mitre_tactics: string[] | null;
  mitre_techniques: string[] | null;
  sigmahq_path: string | null;
  sigmahq_commit: string | null;
  last_synced_at: Timestamp | null;
  // Detection routing category
  category: Generated<PackCategory>;
  // W10: original rule text and last time the rule produced a kept match
  raw_yaml: string | null;
  last_fired_at: Timestamp | null;
  // Migration 107: quiet period, support check and evaluation errors
  quiet_until: Generated<Timestamp | null>;
  support_version: Generated<number | null>;
  support_problems: ColumnType<SigmaSupportProblemRow[] | null, string | null | undefined, string | null>;
  support_notice: Generated<'disabled' | 'quiet' | 'ignores_count' | 'alerts_less' | null>;
  eval_error_count: Generated<number>;
  eval_error_message: Generated<string | null>;
  eval_error_at: Generated<Timestamp | null>;
  // Migration 108: state, where the rule comes from, cooldown of its notices
  state: Generated<SigmaRuleState>;
  state_changed_at: Generated<Timestamp | null>;
  state_changed_by: Generated<string | null>;
  state_before_pack_off: Generated<SigmaRuleState | null>;
  linked_alert_paused: Generated<boolean>;
  repository_id: Generated<string | null>;
  repository_path: Generated<string | null>;
  repository_position: Generated<number>;
  repository_commit: Generated<string | null>;
  source_hash: Generated<string | null>;
  source_removed_at: Generated<Timestamp | null>;
  notice_cooldown_seconds: Generated<number | null>;
  notices_held: Generated<number>;
  last_notice_held_at: Generated<Timestamp | null>;
  last_notified_at: Generated<Timestamp | null>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export type SigmaRuleState = 'draft' | 'test' | 'production' | 'off';

// ============================================================================
// Rule states, samples, versions, repositories, compliance tags (migration 108)
// ============================================================================

/** What rules in test find: never in detection_events, kept 30 days. */
export interface TestDetectionsTable {
  time: Timestamp;
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  /** Exactly one of the three is set, as in detection_events. */
  sigma_rule_id: string | null;
  detector_id: Generated<string | null>;
  external_rule_id: Generated<string | null>;
  log_id: string;
  log_time: Generated<Timestamp | null>;
  severity: Severity;
  rule_title: string;
  rule_description: string | null;
  mitre_tactics: string[] | null;
  mitre_techniques: string[] | null;
  service: string;
  log_level: string;
  log_message: string;
  trace_id: string | null;
  matched_fields: ColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>;
  category: Generated<PackCategory>;
  entities: ColumnType<DetectionEntityRow[] | null, string | null | undefined, string | null>;
  primary_entity_type: Generated<DetectionEntityType | null>;
  primary_entity_value: Generated<string | null>;
  /** The key it would have been grouped by; null when it would open nothing. */
  grouping_key: Generated<string | null>;
}

export interface SigmaRuleSamplesTable {
  id: Generated<string>;
  organization_id: string;
  sigma_rule_id: string;
  project_id: string | null;
  name: string | null;
  log: ColumnType<Record<string, unknown>, string, string>;
  should_match: boolean;
  last_matched: Generated<boolean | null>;
  last_error: Generated<string | null>;
  last_checked_at: Generated<Timestamp | null>;
  created_by: string | null;
  created_at: Generated<Timestamp>;
}

export type SigmaRuleVersionOrigin = 'created' | 'edited' | 'synced' | 'pack' | 'restored' | 'upgrade' | 'before';

export interface SigmaRuleVersionsTable {
  id: Generated<string>;
  organization_id: string;
  sigma_rule_id: string;
  version: number;
  origin: SigmaRuleVersionOrigin;
  yaml: string;
  source_commit: Generated<string | null>;
  restored_from: Generated<number | null>;
  created_by: string | null;
  created_at: Generated<Timestamp>;
}

export interface SigmaRepositoriesTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  /** 'sigmahq' is only how SigmaHQ is updated, at most one row per organization. */
  kind: Generated<'git' | 'sigmahq'>;
  name: string;
  url: string | null;
  branch: string | null;
  folder: Generated<string>;
  /** Sealed (utils/secret-box.ts). */
  token: Generated<string | null>;
  enabled: Generated<boolean>;
  update_mode: Generated<'auto' | 'review'>;
  initial_state: Generated<SigmaRuleState>;
  pinned_commit: Generated<string | null>;
  current_commit: Generated<string | null>;
  last_checked_at: Generated<Timestamp | null>;
  last_success_at: Generated<Timestamp | null>;
  next_check_at: Generated<Timestamp | null>;
  last_error: Generated<string | null>;
  failing_since: Generated<Timestamp | null>;
  failure_notified_at: Generated<Timestamp | null>;
  claimed_at: Generated<Timestamp | null>;
  created_by: string | null;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

/** Instance-wide: the official packages, no tenant data. */
export interface SigmahqReleasesTable {
  tag: string;
  published_at: Timestamp | null;
  downloaded_at: Generated<Timestamp>;
  sha256: string;
  package: Buffer;
}

export interface SigmaSyncChangesTable {
  id: Generated<string>;
  run_id: string;
  organization_id: string;
  kind: 'added' | 'changed' | 'moved' | 'removed' | 'invalid';
  path: string;
  previous_path: Generated<string | null>;
  position: Generated<number>;
  sigma_id: Generated<string | null>;
  title: Generated<string | null>;
  sigma_rule_id: Generated<string | null>;
  before_yaml: Generated<string | null>;
  after_yaml: Generated<string | null>;
  message: Generated<string | null>;
}

export interface SigmaRuleComplianceTagsTable {
  sigma_rule_id: string;
  organization_id: string;
  framework: string;
  control: string;
  status: Generated<'proposed' | 'confirmed' | 'dismissed'>;
  origin: 'pack' | 'technique' | 'manual';
  decided_by: Generated<string | null>;
  decided_at: Generated<Timestamp | null>;
  created_at: Generated<Timestamp>;
}

// ============================================================================
// SIEM foundations (migration 107)
// ============================================================================

export interface SigmaSupportProblemRow {
  code: string;
  message: string;
  path: string;
}

export type DetectionEntityType = 'ip' | 'user' | 'host' | 'service';
export type DetectionGroupingState = 'pending' | 'grouped' | 'apart';

export interface DetectionEntityRow {
  type: DetectionEntityType;
  value: string;
  isPublicIp: boolean;
}

/** Notice of a security incident still to be queued. */
export interface PendingNoticeRow {
  id: string;
  kind: 'opened' | 'updated';
  /** Severity before it rose. */
  severityFrom?: Severity;
  /** Critical and high rules that joined since the last notice. */
  rules?: string[];
  /** A campaign grew: detections it had at the last notice. */
  grownFrom?: number;
  /** Waits for the next summary instead of going out alone. */
  held?: boolean;
}

export interface IncidentGroupingKeysTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  grouping_key: string;
  incident_id: string | null;
  released_at: Generated<Timestamp | null>;
  last_detection_at: Generated<Timestamp>;
  muted_until: Generated<Timestamp | null>;
  muted_rule_ids: Generated<string[] | null>;
  created_at: Generated<Timestamp>;
}

export interface SigmaLogsourceMappingsTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  service_pattern: string;
  product: Generated<string | null>;
  category: Generated<string | null>;
  service: Generated<string | null>;
  quiet_until: Generated<Timestamp | null>;
  created_by: Generated<string | null>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface SigmaFieldAliasesTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  service_pattern: Generated<string | null>;
  field: string;
  aliases: Generated<string[]>;
  quiet_aliases: Generated<string[]>;
  quiet_until: Generated<Timestamp | null>;
  removed_at: Generated<Timestamp | null>;
  created_by: Generated<string | null>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface SigmaRuleOverridesTable {
  sigma_rule_id: string;
  organization_id: string;
  level: Generated<Severity | null>;
  source_level: Generated<string | null>;
  project_ids: Generated<string[] | null>;
  notes: Generated<string | null>;
  email_recipients: Generated<string[] | null>;
  channel_ids: Generated<string[] | null>;
  /** Migration 108. */
  notice_cooldown_seconds: Generated<number | null>;
  updated_by: Generated<string | null>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface SigmaSyncRunsTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  commit_hash: string | null;
  success: boolean;
  imported: Generated<number>;
  failed: Generated<number>;
  skipped: Generated<number>;
  unsupported: Generated<number>;
  started_at: Generated<Timestamp>;
  finished_at: Generated<Timestamp>;
  // Migration 108. Repository null = SigmaHQ.
  repository_id: Generated<string | null>;
  previous_commit: Generated<string | null>;
  state: Generated<'applied' | 'waiting' | 'dismissed' | 'replaced'>;
  added: Generated<number>;
  changed: Generated<number>;
  removed: Generated<number>;
  invalid: Generated<number>;
  started_by: Generated<string | null>;
  decided_by: Generated<string | null>;
  decided_at: Generated<Timestamp | null>;
}

export interface SigmaSyncEntriesTable {
  id: Generated<string>;
  run_id: string;
  organization_id: string;
  status: 'error' | 'warning' | 'unsupported';
  rule: string;
  title: string | null;
  sigma_rule_id: string | null;
  message: string;
}

export interface SigmaRuleReadinessTable {
  sigma_rule_id: string;
  project_id: string;
  organization_id: string;
  state: SigmaReadinessState;
  missing: Generated<string[]>;
  checked_at: Generated<Timestamp>;
}

export interface SigmaReadinessStateTable {
  project_id: string;
  organization_id: string;
  checked_at: Generated<Timestamp | null>;
  requested_at: Generated<Timestamp | null>;
  claimed_at: Generated<Timestamp | null>;
  resume_at: Generated<Timestamp | null>;
  failures: Generated<number>;
}

export interface SigmaServiceFactsTable {
  project_id: string;
  service: string;
  organization_id: string;
  /** Metadata key -> day (YYYY-MM-DD) it was last seen; written as JSON text. */
  keys: ColumnType<Record<string, string>, string | undefined, string>;
  products: Generated<string[]>;
  categories: Generated<string[]>;
  last_minute: Generated<Timestamp | null>;
  checked_at: Generated<Timestamp | null>;
  failures: Generated<number>;
  retry_at: Generated<Timestamp | null>;
}

// SpanKind and SpanStatusCode are imported from @logtide/shared

export interface TracesTable {
  trace_id: string;
  organization_id: string;
  project_id: string;
  service_name: string;
  root_service_name: string | null;
  root_operation_name: string | null;
  start_time: Timestamp;
  end_time: Timestamp;
  duration_ms: number;
  span_count: number;
  error: boolean;
  created_at: Generated<Timestamp>;
}

export interface SpansTable {
  time: Timestamp;
  span_id: string;
  trace_id: string;
  parent_span_id: string | null;
  organization_id: string;
  project_id: string;
  service_name: string;
  operation_name: string;
  start_time: Timestamp;
  end_time: Timestamp;
  duration_ms: number;
  kind: SpanKind | null;
  status_code: SpanStatusCode | null;
  status_message: string | null;
  attributes: ColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>;
  events: ColumnType<Array<Record<string, unknown>> | null, Array<Record<string, unknown>> | null, Array<Record<string, unknown>> | null>;
  links: ColumnType<Array<Record<string, unknown>> | null, Array<Record<string, unknown>> | null, Array<Record<string, unknown>> | null>;
  resource_attributes: ColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>;
  // OTLP instrumentation scope (migration 087); optional on insert.
  scope_name: ColumnType<string | null, string | null | undefined, string | null>;
  scope_version: ColumnType<string | null, string | null | undefined, string | null>;
  // How many spans this one stands for (migration 089); null reads as 1.
  sample_weight: ColumnType<number | null, number | null | undefined, number | null>;
  created_at: Generated<Timestamp>;
}

// ============================================================================
// CONTINUOUS AGGREGATES (TimescaleDB Materialized Views)
// ============================================================================
// These are pre-computed aggregations for fast dashboard queries

export interface LogsHourlyStatsTable {
  bucket: Timestamp;
  project_id: string | null;
  level: LogLevel;
  service: string;
  log_count: number;
}

export interface LogsDailyStatsTable {
  bucket: Timestamp;
  project_id: string | null;
  level: LogLevel;
  service: string;
  log_count: number;
}

// ============================================================================
// SPANS CONTINUOUS AGGREGATES
// ============================================================================

export interface SpansHourlyStatsTable {
  bucket: Timestamp;
  project_id: string;
  service_name: string;
  span_count: number;
  duration_p50_ms: number | null;
  duration_p95_ms: number | null;
  duration_p99_ms: number | null;
  duration_min_ms: number | null;
  duration_max_ms: number | null;
  duration_avg_ms: number | null;
  error_rate: number | null; // 0.0 to 1.0
  error_count: number | null;
}

export interface SpansDailyStatsTable {
  bucket: Timestamp;
  project_id: string;
  service_name: string;
  span_count: number;
  duration_p50_ms: number | null;
  duration_p95_ms: number | null;
  duration_p99_ms: number | null;
  duration_min_ms: number | null;
  duration_max_ms: number | null;
  duration_avg_ms: number | null;
  error_rate: number | null;
  error_count: number | null;
}

// ============================================================================
// DETECTION EVENTS CONTINUOUS AGGREGATES (SIEM Dashboard)
// ============================================================================

export interface DetectionEventsHourlyStatsTable {
  bucket: Timestamp;
  organization_id: string;
  project_id: string | null;
  severity: Severity;
  sigma_rule_id: string | null;
  rule_title: string;
  service: string;
  detection_count: number;
}

export interface DetectionEventsDailyStatsTable {
  bucket: Timestamp;
  organization_id: string;
  project_id: string | null;
  severity: Severity;
  detection_count: number;
}

export interface DetectionEventsRuleStatsTable {
  date: Timestamp;
  organization_id: string;
  project_id: string | null;
  sigma_rule_id: string | null;
  rule_title: string;
  severity: Severity;
  detection_count: number;
}

// Checklist items state stored as JSON: { "item-id": true, ... }
export type ChecklistItemsState = Record<string, boolean>;

export interface UserOnboardingTable {
  id: Generated<string>;
  user_id: string;
  checklist_items: ColumnType<ChecklistItemsState, ChecklistItemsState, ChecklistItemsState>;
  checklist_collapsed: Generated<boolean>;
  checklist_dismissed: Generated<boolean>;
  tutorial_completed: Generated<boolean>;
  tutorial_step: Generated<number>;
  tutorial_skipped: Generated<boolean>;
  // Resume position (migration 071)
  onboarding_step: ColumnType<string | null, string | null | undefined, string | null>;
  organization_id: ColumnType<string | null, string | null | undefined, string | null>;
  project_id: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

// ============================================================================
// SIEM TABLES (Security Incident & Event Management)
// ============================================================================

// Severity and IncidentStatus are imported from @logtide/shared

export interface DetectionEventsTable {
  time: Timestamp;
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  /** Migration 109: exactly one of sigma_rule_id, detector_id and external_rule_id is set. */
  sigma_rule_id: string | null;
  detector_id: Generated<string | null>;
  external_rule_id: Generated<string | null>;
  log_id: string;
  severity: Severity;
  rule_title: string;
  rule_description: string | null;
  mitre_tactics: string[] | null;
  mitre_techniques: string[] | null;
  service: string;
  log_level: string;
  log_message: string;
  trace_id: string | null;
  matched_fields: ColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>;
  incident_id: string | null;
  category: Generated<PackCategory>;
  // Migration 107. NULL on detections written before the upgrade.
  entities: ColumnType<DetectionEntityRow[] | null, string | null | undefined, string | null>;
  primary_entity_type: Generated<DetectionEntityType | null>;
  primary_entity_value: Generated<string | null>;
  grouping_state: Generated<DetectionGroupingState | null>;
  grouping_key: Generated<string | null>;
  /** Time of the log; `time` is when the detection was stored. */
  log_time: Generated<Timestamp | null>;
}

export interface IncidentsTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  title: string;
  description: string | null;
  severity: Severity;
  status: Generated<IncidentStatus>;
  assignee_id: string | null;
  trace_id: string | null;
  time_window_start: Timestamp | null;
  time_window_end: Timestamp | null;
  detection_count: Generated<number>;
  affected_services: string[] | null;
  mitre_tactics: string[] | null;
  mitre_techniques: string[] | null;
  ip_reputation: ColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>;
  geo_data: ColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>;
  source: Generated<string>;
  monitor_id: string | null;
  // --- 1.6 F4: incidents generalization (migration 062) ---
  alert_rule_id: string | null;
  acknowledged_at: Timestamp | null;
  acknowledged_by: string | null;
  resolved_by: string | null;
  last_event_at: Generated<Timestamp>;
  // --- end F4 ---
  /** Host behind a `hardware` incident (migration 079); null for every other source or after the host was deleted. */
  hardware_host_id: string | null;
  // Migration 107
  previous_incident_id: Generated<string | null>;
  merged_into_incident_id: Generated<string | null>;
  manual_severity: Generated<Severity | null>;
  notified_at: Generated<Timestamp | null>;
  /** Detections it had when people were last told. */
  notified_count: Generated<number | null>;
  pending_notice: ColumnType<PendingNoticeRow | null, string | null | undefined, string | null>;
  // Migration 108: case fields. Priority null = the one proposed from the severity.
  priority: Generated<'P1' | 'P2' | 'P3' | 'P4' | null>;
  tlp: Generated<'RED' | 'AMBER+STRICT' | 'AMBER' | 'GREEN' | 'CLEAR' | null>;
  case_reference: Generated<string | null>;
  // Migration 109, `external` incidents only.
  receiver_id: Generated<string | null>;
  external_url: Generated<string | null>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
  resolved_at: Timestamp | null;
}

// ============================================================================
// SERVICE HEALTH MONITORING TABLES
// ============================================================================

export type MonitorType = 'http' | 'tcp' | 'heartbeat' | 'log_heartbeat' | 'ssl' | 'dns' | 'domain';
export type MonitorStatusValue = 'up' | 'down' | 'unknown';

export interface MonitorHttpConfig {
  method?: string;
  expectedStatus?: number;
  headers?: Record<string, string>;
  bodyAssertion?: { type: 'contains'; value: string } | { type: 'regex'; pattern: string };
}

export interface MonitorsTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string;
  name: string;
  type: MonitorType;
  target: string | null;
  interval_seconds: Generated<number>;
  timeout_seconds: Generated<number>;
  failure_threshold: Generated<number>;
  auto_resolve: Generated<boolean>;
  enabled: Generated<boolean>;
  http_config: MonitorHttpConfig | null;
  severity: Generated<string>;
  grace_period_seconds: number | null;
  // --- W12 uptime and status page ---
  display_name: string | null;
  group_name: string | null;
  display_order: Generated<number>;
  check_config: unknown | null;
  // --- end W12 ---
  show_on_status_page: Generated<boolean>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface MonitorStatusTable {
  monitor_id: string;
  status: Generated<MonitorStatusValue>;
  consecutive_failures: Generated<number>;
  consecutive_successes: Generated<number>;
  last_checked_at: Timestamp | null;
  last_status_change_at: Timestamp | null;
  response_time_ms: number | null;
  last_error_code: string | null;
  incident_id: string | null;
  // W12: last check detail (ssl certificate facts, dns records)
  detail: unknown | null;
  // Domain expiry (migration 105)
  expiry_state: ColumnType<unknown, string | null | undefined, string | null>;
  expiry_notice: ColumnType<unknown, string | null | undefined, string | null>;
  updated_at: Generated<Timestamp>;
}

/** Registry lookups shared by every domain monitor; global, no tenant data. */
export interface DomainExpiryLookupsTable {
  domain: string;
  reason: string | null;
  expires_at: Timestamp | null;
  source: string | null;
  read_at: Timestamp | null;
  attempted_at: Timestamp | null;
  failures: Generated<number>;
  next_attempt_at: Timestamp;
  claimed_until: Timestamp | null;
}

export interface MonitorResultsTable {
  time: Timestamp;
  id: Generated<string>;
  monitor_id: string;
  organization_id: string;
  project_id: string;
  status: 'up' | 'down';
  response_time_ms: number | null;
  status_code: number | null;
  error_code: string | null;
  is_heartbeat: Generated<boolean>;
}

export interface MonitorUptimeDailyTable {
  bucket: Timestamp;
  monitor_id: string;
  organization_id: string;
  project_id: string;
  total_checks: number;
  successful_checks: number;
  uptime_pct: number | null;
}

// ============================================================================
// STATUS PAGE INCIDENTS
// ============================================================================

export type StatusIncidentStatus = 'investigating' | 'identified' | 'monitoring' | 'resolved';
export type StatusIncidentSeverity = 'minor' | 'major' | 'critical';

export interface StatusIncidentsTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string;
  title: string;
  status: Generated<StatusIncidentStatus>;
  severity: Generated<StatusIncidentSeverity>;
  created_by: string | null;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
  resolved_at: Timestamp | null;
  // W12: the shared incident this status update was published from
  source_incident_id: string | null;
}

export interface StatusIncidentUpdatesTable {
  id: Generated<string>;
  incident_id: string;
  status: StatusIncidentStatus;
  message: string;
  created_by: string | null;
  created_at: Generated<Timestamp>;
}

// --- W12 status page tables ---

export interface StatusPageConfigTable {
  project_id: string;
  organization_id: string;
  title: string | null;
  description: string | null;
  logo_url: string | null;
  accent_color: string | null;
  show_monitor_types: Generated<boolean>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface StatusPageSubscribersTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string;
  email: string;
  email_normalized: string;
  confirm_token_hash: string | null;
  confirm_expires_at: Timestamp | null;
  confirmed_at: Timestamp | null;
  last_confirmation_sent_at: Timestamp | null;
  confirmation_send_count: Generated<number>;
  confirmation_window_started_at: Timestamp | null;
  created_at: Generated<Timestamp>;
}

export interface StatusIncidentMonitorsTable {
  incident_id: string;
  monitor_id: string;
}

export interface MaintenanceMonitorsTable {
  maintenance_id: string;
  monitor_id: string;
}

// ============================================================================
// SCHEDULED MAINTENANCES
// ============================================================================

export type MaintenanceStatus = 'scheduled' | 'in_progress' | 'completed';

export interface ScheduledMaintenancesTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string;
  title: string;
  description: string | null;
  status: Generated<MaintenanceStatus>;
  scheduled_start: Timestamp;
  scheduled_end: Timestamp;
  actual_start: Timestamp | null;
  actual_end: Timestamp | null;
  auto_update_status: Generated<boolean>;
  created_by: string | null;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface IncidentAlertsTable {
  id: Generated<string>;
  incident_id: string;
  detection_event_id: string | null;
  alert_history_id: string | null;
  added_at: Generated<Timestamp>;
}

export interface IncidentCommentsTable {
  id: Generated<string>;
  incident_id: string;
  // null once the author deleted the account (migration 101).
  user_id: ColumnType<string | null, string, string>;
  comment: string;
  edited: Generated<boolean>;
  edited_at: Timestamp | null;
  created_at: Generated<Timestamp>;
}

export interface IncidentHistoryTable {
  id: Generated<string>;
  incident_id: string;
  user_id: string | null;  // Nullable: trigger might not find user context
  action: string;
  field_name: string | null;
  old_value: string | null;
  new_value: string | null;
  metadata: ColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>;
  created_at: Generated<Timestamp>;
}

// ============================================================================
// EXCEPTION TRACKING TABLES
// ============================================================================

// ExceptionLanguage and ErrorGroupStatus are imported from @logtide/shared

export interface ExceptionsTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  log_id: string;
  exception_type: string;
  exception_message: string | null;
  language: ExceptionLanguage;
  fingerprint: string;
  raw_stack_trace: string;
  frame_count: number;
  service: string | null;
  top_frame: string | null;
  created_at: Generated<Timestamp>;
}

export interface StackFramesTable {
  id: Generated<string>;
  exception_id: string;
  frame_index: number;
  file_path: string;
  function_name: string | null;
  line_number: number | null;
  column_number: number | null;
  is_app_code: boolean;
  code_context: ColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>;
  metadata: ColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>;
  original_file: string | null;
  original_line: number | null;
  original_column: number | null;
  original_function: string | null;
  created_at: Generated<Timestamp>;
}

export interface SourceMapsTable {
  id: Generated<string>;
  project_id: string;
  organization_id: string;
  release: string;
  file_name: string;
  file_size: number;
  storage_path: string;
  uploaded_at: Generated<Timestamp>;
}

export interface ErrorGroupsTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  fingerprint: string;
  exception_type: string;
  exception_message: string | null;
  language: ExceptionLanguage;
  occurrence_count: number;
  first_seen: Timestamp;
  last_seen: Timestamp;
  status: Generated<ErrorGroupStatus>;
  resolved_at: Timestamp | null;
  resolved_by: string | null;
  affected_services: string[] | null;
  sample_log_id: string | null;
  merge_key: string | null;
  last_notified_at: Timestamp | null;
  // ux16 W5 triage fields
  assigned_to: string | null;
  regressed_at: Timestamp | null;
  ignored_until: Timestamp | null;
  ignore_until_count: number | null;
  ignored_event_count: Generated<number>;
  // end ux16 W5 triage fields
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface UserIdentitiesTable {
  id: Generated<string>;
  user_id: string;
  provider_id: string;
  provider_user_id: string;
  metadata: ColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>;
  last_login_at: Timestamp | null;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface OidcStatesTable {
  id: Generated<string>;
  state: string;
  nonce: string;
  code_verifier: string; // PKCE code verifier for token exchange
  provider_id: string;
  redirect_uri: string; // Required for OIDC token exchange
  created_at: Generated<Timestamp>;
}

// ============================================================================
// SYSTEM SETTINGS TABLE
// ============================================================================

export interface SystemSettingsTable {
  key: string;
  value: ColumnType<unknown, unknown, unknown>; // JSONB - can be any JSON value
  description: string | null;
  updated_at: Generated<Timestamp>;
  updated_by: string | null;
}

// ============================================================================
// EXTERNAL AUTHENTICATION TABLES (LDAP/OIDC)
// ============================================================================

// AuthProviderType is imported from @logtide/shared

export interface AuthProvidersTable {
  id: Generated<string>;
  type: AuthProviderType;
  name: string;
  slug: string;
  enabled: Generated<boolean>;
  is_default: Generated<boolean>;
  display_order: Generated<number>;
  icon: string | null;
  config: ColumnType<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface UserIdentitiesTable {
  id: Generated<string>;
  user_id: string;
  provider_id: string;
  provider_user_id: string;
  metadata: ColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>;
  last_login_at: Timestamp | null;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface OidcStatesTable {
  id: Generated<string>;
  state: string;
  nonce: string;
  code_verifier: string; // PKCE code verifier for token exchange
  provider_id: string;
  redirect_uri: string; // Required for OIDC token exchange
  created_at: Generated<Timestamp>;
}

// ============================================================================
// SYSTEM SETTINGS TABLE
// ============================================================================

export interface SystemSettingsTable {
  key: string;
  value: ColumnType<unknown, unknown, unknown>; // JSONB - can be any JSON value
  description: string | null;
  updated_at: Generated<Timestamp>;
  updated_by: string | null;
}

// ============================================================================
// DETECTION PACKS TABLE
// ============================================================================

// Type for custom thresholds in detection packs (Sigma-based)
type PackThresholdOverride = { level?: SigmaLevel; emailEnabled?: boolean; webhookEnabled?: boolean };
type PackThresholdMap = Record<string, PackThresholdOverride> | null;

export interface DetectionPackActivationsTable {
  id: Generated<string>;
  organization_id: string;
  pack_id: string;
  enabled: Generated<boolean>;
  custom_thresholds: ColumnType<PackThresholdMap, PackThresholdMap, PackThresholdMap>;
  activated_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

// ============================================================================
// LOG IDENTIFIERS TABLE (Event Correlation)
// ============================================================================

export interface LogIdentifiersTable {
  // Note: This table is a TimescaleDB hypertable without a UUID primary key
  // (converted in migration 018 for performance)
  log_time: Timestamp;
  log_id: string;
  project_id: string;
  organization_id: string;
  identifier_type: string;
  identifier_value: string;
  source_field: string;
  created_at: Generated<Timestamp>;
}

export interface IdentifierPatternsTable {
  id: Generated<string>;
  organization_id: string;
  name: string;
  display_name: string;
  description: string | null;
  pattern: string;
  field_names: string[];
  enabled: Generated<boolean>;
  priority: Generated<number>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

// ============================================================================
// NOTIFICATION CHANNELS TABLES
// ============================================================================

export interface NotificationChannelsTable {
  id: Generated<string>;
  organization_id: string;
  name: string;
  type: NotificationChannelType;
  enabled: Generated<boolean>;
  config: ColumnType<ChannelConfig, ChannelConfig, ChannelConfig>;
  description: string | null;
  created_by: string | null;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface AlertRuleChannelsTable {
  id: Generated<string>;
  alert_rule_id: string;
  channel_id: string;
  created_at: Generated<Timestamp>;
}

export interface SigmaRuleChannelsTable {
  id: Generated<string>;
  sigma_rule_id: string;
  channel_id: string;
  created_at: Generated<Timestamp>;
}

export interface MonitorChannelsTable {
  id: Generated<string>;
  monitor_id: string;
  channel_id: string;
  created_at: Generated<Timestamp>;
}

export interface ProjectHealthIssuesTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string;
  check_key: string;
  severity: 'critical' | 'warning';
  opened_at: Timestamp;
  last_seen_at: Timestamp;
  resolved_at: Timestamp | null;
  details: ColumnType<Record<string, unknown>, string | Record<string, unknown> | undefined, string | Record<string, unknown>>;
  notified_open_at: Timestamp | null;
  notified_resolve_at: Timestamp | null;
  baseline: Generated<boolean>;
  created_at: Generated<Timestamp>;
}

export interface MetricCatalogTable {
  project_id: string;
  metric_name: string;
  metric_type: string;
  unit: string | null;
  description: string | null;
  is_monotonic: boolean | null;
  temporality: 'cumulative' | 'delta' | null;
  first_seen_at: Timestamp;
  last_seen_at: Timestamp;
}

export interface MetricSourcesTable {
  project_id: string;
  host_name: string;
  service_name: string;
  metric_name: string;
  first_seen_at: Timestamp;
  last_seen_at: Timestamp;
}

export interface MetricSourcesStateTable {
  id: Generated<number>;
  engine: string;
  covered_from: Timestamp | null;
  lease_until: Timestamp | null;
  heartbeat_at: Timestamp | null;
}

export interface MetricSourceHolesTable {
  id: Generated<string>;
  hole_from: Timestamp;
  hole_to: Timestamp;
}

export interface HardwareHostsTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string;
  host_name: string;
  status: Generated<'ok' | 'warning' | 'critical' | 'unknown' | 'stale'>;
  components: ColumnType<Record<string, unknown>, string | Record<string, unknown> | undefined, string | Record<string, unknown>>;
  findings: ColumnType<unknown[], string | undefined, string>;
  info: ColumnType<Record<string, unknown>, string | Record<string, unknown> | undefined, string | Record<string, unknown>>;
  collectors: ColumnType<unknown[], string | undefined, string>;
  is_virtual: boolean | null;
  muted: Generated<boolean>;
  first_seen_at: Generated<Timestamp>;
  last_seen_at: Timestamp | null;
  last_evaluated_at: Timestamp | null;
  status_changed_at: Generated<Timestamp>;
  pending_status: 'ok' | 'warning' | 'critical' | null;
  pending_since: Timestamp | null;
  episode_started_at: Timestamp | null;
  episode_incident_id: string | null;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface ProjectHealthStateTable {
  project_id: string;
  organization_id: string;
  first_evaluated_at: Timestamp;
  last_receiving_at: Timestamp | null;
}

export interface ProjectNotificationSettingsTable {
  project_id: string;
  organization_id: string;
  health_channel_ids: ColumnType<string[], string[] | string | undefined, string[] | string>;
  silent_minutes: Generated<number>;
  silent_enabled: Generated<boolean>;
  mutes: ColumnType<Record<string, unknown>, string | Record<string, unknown> | undefined, string | Record<string, unknown>>;
  updated_at: Generated<Timestamp>;
}

export interface IncidentChannelsTable {
  id: Generated<string>;
  incident_id: string;
  channel_id: string;
  created_at: Generated<Timestamp>;
}

export interface ErrorGroupChannelsTable {
  id: Generated<string>;
  error_group_id: string;
  channel_id: string;
  created_at: Generated<Timestamp>;
}

export interface OrganizationDefaultChannelsTable {
  id: Generated<string>;
  organization_id: string;
  event_type: NotificationEventType;
  channel_id: string;
  created_at: Generated<Timestamp>;
}

// ============================================================================
// OUTBOUND WEBHOOK DELIVERY TABLES (#218)
// ============================================================================

export interface WebhookDeliveriesTable {
  id: Generated<string>;
  organization_id: string;
  event_type: string;
  event_id: string;
  url: string;
  status: Generated<string>; // 'pending' | 'delivered' | 'failed' | 'dead'
  attempt_count: Generated<number>;
  max_attempts: Generated<number>;
  next_attempt_at: ColumnType<Date | null, Date | null, Date | null>;
  last_error: string | null;
  metadata: ColumnType<
    Record<string, unknown> | null,
    Record<string, unknown> | null,
    Record<string, unknown> | null
  >;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface WebhookDeliveryAttemptsTable {
  id: Generated<string>;
  delivery_id: string;
  attempt_number: number;
  status_code: number | null;
  duration_ms: number | null;
  response_excerpt: string | null;
  error: string | null;
  created_at: Generated<Timestamp>;
}

// ============================================================================
// INBOUND WEBHOOK RECEIVERS (#155)
// ============================================================================

export interface ReceiversTable {
  id: Generated<string>;
  project_id: string;
  name: string;
  adapter_type: string; // 'github' | 'uptime' | 'odoo' | 'generic' | 'grafana' | 'alertmanager' | 'wazuh'
  token_hash: string;
  field_mapping: ColumnType<
    Record<string, unknown> | null,
    Record<string, unknown> | null,
    Record<string, unknown> | null
  >;
  enabled: Generated<boolean>;
  /** Migration 109: ReceiverIncidentSettings; NULL = logs only. */
  incident_settings: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
  min_level: Generated<number | null>;
  created_at: Generated<Timestamp>;
  last_received_at: ColumnType<Date | null, Date | null, Date | null>;
}

export interface ReceiverEventsTable {
  id: Generated<string>;
  receiver_id: string;
  status: string; // 'pending' | 'processed' | 'skipped' | 'failed'
  raw_payload: ColumnType<
    Record<string, unknown>,
    Record<string, unknown>,
    Record<string, unknown>
  >;
  normalized: ColumnType<unknown | null, unknown | null, unknown | null>;
  error: string | null;
  received_at: Generated<Timestamp>;
}

// ============================================================================
// PII MASKING TABLES
// ============================================================================

export type PiiPatternType = 'builtin' | 'field_name' | 'custom';
export type PiiAction = 'mask' | 'redact' | 'hash';

export interface PiiMaskingRulesTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  name: string;
  display_name: string;
  description: string | null;
  pattern_type: PiiPatternType;
  regex_pattern: string | null;
  field_names: string[];
  action: PiiAction;
  enabled: Generated<boolean>;
  priority: Generated<number>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface OrganizationPiiSaltsTable {
  organization_id: string;
  salt: string;
  created_at: Generated<Timestamp>;
}

// ============================================================================
// AUDIT LOG TABLE
// ============================================================================

export type AuditCategory =
  | 'log_access'
  | 'config_change'
  | 'user_management'
  | 'data_modification';

export type AuditActorType = 'user' | 'apiKey' | 'system';
export type AuditOutcome = 'success' | 'failure';

export interface AuditLogTable {
  time: Generated<Timestamp>;
  id: Generated<string>;
  organization_id: string | null;
  user_id: string | null;
  user_email: string | null;
  action: string;
  category: AuditCategory;
  resource_type: string | null;
  resource_id: string | null;
  ip_address: string | null;
  user_agent: string | null;
  metadata: ColumnType<
    Record<string, unknown> | null,
    Record<string, unknown> | null,
    Record<string, unknown> | null
  >;
  actor_type: AuditActorType | null;
  actor_id: string | null;
  outcome: AuditOutcome | null;
}

// ============================================================================
// METRICS TABLES (OTLP Metrics Ingestion)
// ============================================================================

// ============================================================================
// METRICS CONTINUOUS AGGREGATES
// ============================================================================

export interface MetricsHourlyStatsTable {
  bucket: Timestamp;
  project_id: string;
  metric_name: string;
  metric_type: string;
  service_name: string;
  point_count: number;
  avg_value: number | null;
  sum_value: number | null;
  min_value: number | null;
  max_value: number | null;
}

export interface MetricsDailyStatsTable {
  bucket: Timestamp;
  project_id: string;
  metric_name: string;
  metric_type: string;
  service_name: string;
  point_count: number;
  avg_value: number | null;
  sum_value: number | null;
  min_value: number | null;
  max_value: number | null;
}

export interface MetricsTable {
  time: Timestamp;
  id: Generated<string>;
  organization_id: string;
  project_id: string;
  metric_name: string;
  metric_type: string;
  value: number;
  is_monotonic: boolean | null;
  service_name: string;
  attributes: ColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>;
  resource_attributes: ColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>;
  histogram_data: ColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>;
  has_exemplars: boolean;
}

export interface MetricExemplarsTable {
  time: Timestamp;
  id: Generated<string>;
  metric_id: string;
  organization_id: string;
  project_id: string;
  exemplar_value: number;
  exemplar_time: Timestamp | null;
  trace_id: string | null;
  span_id: string | null;
  attributes: ColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>;
}

// ============================================================================
// CUSTOM DASHBOARDS TABLE
// ============================================================================

export interface CustomDashboardsTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  created_by: string | null;
  name: string;
  description: string | null;
  is_default: Generated<boolean>;
  is_personal: Generated<boolean>;
  schema_version: Generated<number>;
  panels: ColumnType<PanelInstance[], PanelInstance[] | string, PanelInstance[] | string>;
  variables: ColumnType<DashboardVariable[], DashboardVariable[] | string | undefined, DashboardVariable[] | string>;
  /** 'host:<name>' or 'service:<name>' for a copy made with "Customize", else null. */
  source_ref: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

// ============================================================================
// LOG PIPELINES TABLE
// ============================================================================

export interface LogPipelinesTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  name: string;
  description: string | null;
  enabled: Generated<boolean>;
  steps: ColumnType<
    Record<string, unknown>[],
    Record<string, unknown>[],
    Record<string, unknown>[]
  >;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

// ============================================================================
// DIGEST EMAIL REPORTS TABLES
// ============================================================================

export type DigestFrequency = 'daily' | 'weekly';

export interface DigestConfigsTable {
  id: Generated<string>;
  organization_id: string;
  frequency: DigestFrequency;
  delivery_hour: number;           
  delivery_day_of_week: number | null; 
  // Zone of delivery_hour, delivery_day_of_week and the daily figures (migration 112).
  time_zone: Generated<string>;
  enabled: Generated<boolean>;
  last_sent_at: Timestamp | null;
  // JSONB partial map of section key to boolean; NULL means all defaults
  sections: ColumnType<
    Partial<DigestSections> | null,
    Partial<DigestSections> | null,
    Partial<DigestSections> | null
  >;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface DigestRecipientsTable {
  id: Generated<string>;
  organization_id: string;
  digest_config_id: string;
  user_id: string | null;       
  email: string;
  subscribed: Generated<boolean>;
  unsubscribe_token: string;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

// Saved log searches (migration 063)
export interface SavedSearchesTable {
  id: Generated<string>;
  organization_id: string;
  created_by: string | null;
  name: string;
  visibility: Generated<'private' | 'organization'>;
  // Migration 088: 'logs' (every earlier row) or 'traces' (saved trace views)
  kind: Generated<'logs' | 'traces'>;
  state: ColumnType<unknown, string, string>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

/** `tiers` is jsonb: read parsed, written as JSON text. */
export interface AiPricesTable {
  provider: string;
  model: string;
  valid_from: ColumnType<Date, string, string>;
  tiers: ColumnType<PriceTier[], string, string>;
  source: Generated<'bundled' | 'downloaded'>;
  missed: Generated<number>;
  missed_on: ColumnType<Date | null, string | null | undefined, string | null>;
  created_at: Generated<Timestamp>;
}

export interface AiPriceOverridesTable {
  organization_id: string;
  provider: string;
  model: string;
  valid_from: ColumnType<Date, string, string>;
  tiers: ColumnType<PriceTier[], string, string>;
  updated_by: string | null;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface Database {
  ai_prices: AiPricesTable;
  ai_price_overrides: AiPriceOverridesTable;
  logs: LogsTable;
  users: UsersTable;
  sessions: SessionsTable;
  stream_tickets: StreamTicketsTable;
  email_verification_tokens: EmailVerificationTokensTable;
  password_reset_tokens: PasswordResetTokensTable;
  organization_creation_log: OrganizationCreationLogTable;
  organizations: OrganizationsTable;
  organization_members: OrganizationMembersTable;
  organization_invitations: OrganizationInvitationsTable;
  projects: ProjectsTable;
  api_keys: ApiKeysTable;
  access_tokens: AccessTokensTable;
  access_token_projects: AccessTokenProjectsTable;
  alert_rules: AlertRulesTable;
  alert_history: AlertHistoryTable;
  notifications: NotificationsTable;
  sigma_rules: SigmaRulesTable;
  traces: TracesTable;
  spans: SpansTable;
  user_onboarding: UserOnboardingTable;
  // SIEM tables
  detection_events: DetectionEventsTable;
  incidents: IncidentsTable;
  incident_alerts: IncidentAlertsTable;
  incident_comments: IncidentCommentsTable;
  incident_history: IncidentHistoryTable;
  // SIEM foundations (migration 107)
  incident_grouping_keys: IncidentGroupingKeysTable;
  sigma_logsource_mappings: SigmaLogsourceMappingsTable;
  sigma_field_aliases: SigmaFieldAliasesTable;
  sigma_rule_overrides: SigmaRuleOverridesTable;
  sigma_sync_runs: SigmaSyncRunsTable;
  sigma_sync_entries: SigmaSyncEntriesTable;
  test_detections: TestDetectionsTable;
  sigma_rule_samples: SigmaRuleSamplesTable;
  sigma_rule_versions: SigmaRuleVersionsTable;
  sigma_repositories: SigmaRepositoriesTable;
  sigmahq_releases: SigmahqReleasesTable;
  sigma_sync_changes: SigmaSyncChangesTable;
  sigma_rule_compliance_tags: SigmaRuleComplianceTagsTable;
  sigma_rule_readiness: SigmaRuleReadinessTable;
  sigma_readiness_state: SigmaReadinessStateTable;
  sigma_service_facts: SigmaServiceFactsTable;
  // Continuous aggregates (TimescaleDB materialized views)
  logs_hourly_stats: LogsHourlyStatsTable;
  logs_daily_stats: LogsDailyStatsTable;
  /** Per-minute log volume (migration 075, same columns as the hourly aggregate). */
  logs_minute_stats: LogsHourlyStatsTable;
  spans_hourly_stats: SpansHourlyStatsTable;
  spans_daily_stats: SpansDailyStatsTable;
  detection_events_hourly_stats: DetectionEventsHourlyStatsTable;
  detection_events_daily_stats: DetectionEventsDailyStatsTable;
  detection_events_rule_stats: DetectionEventsRuleStatsTable;
  metrics_hourly_stats: MetricsHourlyStatsTable;
  metrics_daily_stats: MetricsDailyStatsTable;
  // Exception tracking tables
  exceptions: ExceptionsTable;
  stack_frames: StackFramesTable;
  error_groups: ErrorGroupsTable;
  // External authentication tables
  auth_providers: AuthProvidersTable;
  user_identities: UserIdentitiesTable;
  oidc_states: OidcStatesTable;
  // System settings
  system_settings: SystemSettingsTable;
  // Detection packs
  detection_pack_activations: DetectionPackActivationsTable;
  // Event correlation
  log_identifiers: LogIdentifiersTable;
  identifier_patterns: IdentifierPatternsTable;
  // Issue trackers
  issue_integrations: IssueIntegrationsTable;
  error_group_issues: ErrorGroupIssuesTable;
  project_issue_destinations: ProjectIssueDestinationsTable;
  // Notification channels
  notification_channels: NotificationChannelsTable;
  alert_rule_channels: AlertRuleChannelsTable;
  sigma_rule_channels: SigmaRuleChannelsTable;
  incident_channels: IncidentChannelsTable;
  error_group_channels: ErrorGroupChannelsTable;
  organization_default_channels: OrganizationDefaultChannelsTable;
  monitor_channels: MonitorChannelsTable;
  project_health_issues: ProjectHealthIssuesTable;
  project_notification_settings: ProjectNotificationSettingsTable;
  project_health_state: ProjectHealthStateTable;
  // Hardware health (migration 079)
  hardware_hosts: HardwareHostsTable;
  // Metric catalog (migration 081)
  metric_catalog: MetricCatalogTable;
  // Metric sources (migration 095)
  metric_sources: MetricSourcesTable;
  metric_sources_state: MetricSourcesStateTable;
  metric_source_holes: MetricSourceHolesTable;
  // PII masking
  pii_masking_rules: PiiMaskingRulesTable;
  organization_pii_salts: OrganizationPiiSaltsTable;
  // Audit log
  audit_log: AuditLogTable;
  // Source maps
  sourcemaps: SourceMapsTable;
  // Metrics (OTLP)
  metrics: MetricsTable;
  metric_exemplars: MetricExemplarsTable;
  // Log pipelines
  log_pipelines: LogPipelinesTable;
  // Custom dashboards
  custom_dashboards: CustomDashboardsTable;
  // Service health monitoring
  monitors: MonitorsTable;
  monitor_status: MonitorStatusTable;
  monitor_results: MonitorResultsTable;
  domain_expiry_lookups: DomainExpiryLookupsTable;
  monitor_uptime_daily: MonitorUptimeDailyTable;
  // Status page incidents & maintenances
  status_incidents: StatusIncidentsTable;
  status_incident_updates: StatusIncidentUpdatesTable;
  scheduled_maintenances: ScheduledMaintenancesTable;
  status_page_config: StatusPageConfigTable;
  status_page_subscribers: StatusPageSubscribersTable;
  status_incident_monitors: StatusIncidentMonitorsTable;
  maintenance_monitors: MaintenanceMonitorsTable;
  // Digest email reports
  digest_configs: DigestConfigsTable;
  digest_recipients: DigestRecipientsTable;
  // Resource usage metering (#212)
  metering_events: MeteringEventsTable;
  // Per-organization feature entitlements (#214)
  organization_entitlements: OrganizationEntitlementsTable;
  // Outbound webhook delivery (#218)
  webhook_deliveries: WebhookDeliveriesTable;
  webhook_delivery_attempts: WebhookDeliveryAttemptsTable;
  // Inbound webhook receivers (#155)
  receivers: ReceiversTable;
  receiver_events: ReceiverEventsTable;
  // W10: sigma exceptions
  sigma_rule_exceptions: SigmaRuleExceptionsTable;
  // Saved log searches
  saved_searches: SavedSearchesTable;
  // Detectors, risk score, external sources (migration 109)
  detectors: DetectorsTable;
  detector_logins: DetectorLoginsTable;
  detector_known_places: DetectorKnownPlacesTable;
  detector_addresses: DetectorAddressesTable;
  service_volume_windows: ServiceVolumeWindowsTable;
  service_volume_states: ServiceVolumeStatesTable;
  external_rules: ExternalRulesTable;
  entity_groups: EntityGroupsTable;
  entity_risk_resets: EntityRiskResetsTable;
  organization_detection_settings: OrganizationDetectionSettingsTable;
  external_incidents: ExternalIncidentsTable;
}

// ============================================================================
// W10: sigma exceptions
// ============================================================================
export interface SigmaRuleExceptionsTable {
  id: Generated<string>;
  organization_id: string;
  /** Exactly one of the three sources is set (migration 109). */
  sigma_rule_id: string | null;
  detector_id: Generated<string | null>;
  external_rule_id: Generated<string | null>;
  conditions: ColumnType<
    Array<{ field: string; operator: 'equals' | 'contains' | 'in'; values: string[] }>,
    string,
    string
  >;
  reason: string | null;
  expires_at: Timestamp | null;
  // BIGINT comes back from pg as a string
  hit_count: Generated<string>;
  last_hit_at: Timestamp | null;
  created_by: string | null;
  created_at: Generated<Timestamp>;
}

// W8 (1.6) alert rule lifecycle, migration 065. Declaration merging extends AlertRulesTable above.
export type AlertRuleState = 'ok' | 'firing';

export interface AlertRulesTable {
  query: string | null;
  state: Generated<AlertRuleState>;
  last_triggered_at: Timestamp | null;
  last_evaluated_at: Timestamp | null;
  last_notified_at: Timestamp | null;
  snoozed_until: Timestamp | null;
  renotify_minutes: number | null;
}

// 1.8 metric alert rules, migration 083. Declaration merging extends the tables above.
export interface AlertRulesTable {
  metric_config: ColumnType<MetricAlertConfig | null, string | null, string | null>;
}

// 1.9 span alert rules, migration 090. Declaration merging extends the table above.
export interface AlertRulesTable {
  span_config: ColumnType<SpanAlertConfig | null, string | null, string | null>;
  last_error: string | null;
  last_error_at: Timestamp | null;
  /** Migration 092: timeouts in a row, 0 after a success or an edit. */
  consecutive_timeouts: Generated<number>;
}

export interface AlertHistoryTable {
  metric_metadata: ColumnType<
    MetricAlertInstancePayload | null,
    string | null | undefined,
    string | null
  >;
}

export interface AlertMetricInstancesTable {
  rule_id: string;
  organization_id: string;
  group_key: string;
  labels: ColumnType<Record<string, string>, string | undefined, string>;
  state: Generated<AlertRuleState>;
  consecutive_breaches: Generated<number>;
  last_value: number | null;
  last_triggered_at: Timestamp | null;
  last_notified_at: Timestamp | null;
  no_data_since: Timestamp | null;
  no_data_evaluations: Generated<number>;
  updated_at: Generated<Timestamp>;
}

// ============================================================================
// ISSUE TRACKERS
// ============================================================================

export interface ErrorGroupIssuesTable {
  id: Generated<string>;
  organization_id: string;
  error_group_id: string;
  integration_id: string | null;
  provider: 'github' | 'linear' | 'jira';
  state: 'creating' | 'linked' | 'needs_check';
  claim: Generated<string>;
  destination_name: string | null;
  issue_key: string | null;
  issue_url: string | null;
  issue_scope: string | null;
  issue_external_id: ColumnType<string | null, string | null | undefined, string | null>;
  issue_state: 'open' | 'closed' | null;
  state_checked_at: Timestamp | null;
  created_by: string | null;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface IssueIntegrationsTable {
  id: Generated<string>;
  organization_id: string;
  provider: 'github' | 'linear' | 'jira';
  name: string;
  account: string;
  config: ColumnType<Record<string, unknown>, Record<string, unknown> | undefined, Record<string, unknown>>;
  /** Sealed token, see utils/secret-box. */
  secret: string;
  status: Generated<'ok' | 'reconnect'>;
  paused_until: ColumnType<Date | null, Date | null | undefined, Date | null>;
  created_by: string | null;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface ProjectIssueDestinationsTable {
  project_id: string;
  organization_id: string;
  integration_id: string;
  destination_id: string;
  destination_name: string;
  issue_type_id: string | null;
  issue_type_name: string | null;
  labels: Generated<string[]>;
  updated_at: Generated<Timestamp>;
}

export interface Database {
  alert_metric_instances: AlertMetricInstancesTable;
}

/** Notices of alert rules the queue does not have yet (migration 113). */
export interface AlertPendingNoticesTable {
  id: Generated<string>;
  organization_id: string;
  rule_id: string;
  job_key: string;
  notice: ColumnType<AlertNotice, string, string>;
  offer_after: Timestamp;
  created_at: Generated<Timestamp>;
}

export interface Database {
  alert_pending_notices: AlertPendingNoticesTable;
}

// ============================================================================
// Detectors, risk score, external sources (migration 109)
// ============================================================================

export type DetectorType = 'impossible_travel' | 'log_volume';
export type DetectorState = 'draft' | 'test' | 'production' | 'off';
export type RiskEntityType = 'ip' | 'host' | 'user';

export interface DetectorsTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  type: DetectorType;
  name: string;
  state: Generated<DetectorState>;
  severity: Generated<Severity>;
  config: ColumnType<Record<string, unknown>, string | undefined, string>;
  opens_incident: Generated<boolean>;
  channel_ids: string[] | null;
  email_recipients: string[] | null;
  last_fired_at: Timestamp | null;
  created_by: string | null;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
  /** State the job of the detector keeps; never returned as configuration. */
  runtime: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
}

export interface DetectorLoginsTable {
  /** bigint: the driver returns it as a string. */
  id: Generated<string>;
  organization_id: string;
  project_id: string;
  detector_id: string;
  user_key: string;
  ip: string | null;
  place: string;
  country: string | null;
  latitude: number;
  longitude: number;
  accuracy_km: Generated<number>;
  log_id: string;
  log_time: Timestamp;
  created_at: Generated<Timestamp>;
}

export interface DetectorKnownPlacesTable {
  id: Generated<string>;
  organization_id: string;
  detector_id: string;
  user_key: string;
  place_a: string;
  place_b: string;
  status: Generated<'seen' | 'learned' | 'confirmed'>;
  seen_days: Generated<Date[] | string[]>;
  last_alerted_at: Timestamp | null;
  confirmed_by: string | null;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
  /** NULL: for good. */
  expires_at: Generated<Timestamp | null>;
}

export interface DetectorAddressesTable {
  id: Generated<string>;
  organization_id: string;
  detector_id: string;
  ip: string;
  status: Generated<'pending' | 'office' | 'vpn' | 'attack'>;
  users: Generated<number>;
  incident_id: string | null;
  proposed_at: Generated<Timestamp>;
  last_notice_at: Timestamp | null;
  decided_by: string | null;
  decided_at: Timestamp | null;
}

export interface ServiceVolumeWindowsTable {
  organization_id: string;
  project_id: string;
  detector_id: string;
  service: string;
  window_start: Timestamp;
  total: Generated<number>;
  errors: Generated<number>;
  anomalous: Generated<boolean>;
  in_incident: Generated<boolean>;
  /** bigint: read as a string. */
  first_total: ColumnType<string | null, number | string | null | undefined, number | string | null>;
}

export interface ServiceVolumeStatesTable {
  organization_id: string;
  project_id: string;
  detector_id: string;
  service: string;
  watched_since: Timestamp;
  judged_until: Timestamp | null;
  delay_windows: Generated<number>;
  episodes: ColumnType<Record<string, unknown>, string | undefined, string>;
}

export interface ExternalRulesTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string;
  receiver_id: string | null;
  external_id: string;
  title: string;
  description: string | null;
  severity: Severity;
  mitre_tactics: string[] | null;
  mitre_techniques: string[] | null;
  created_at: Generated<Timestamp>;
  last_seen_at: Generated<Timestamp>;
}

export interface EntityGroupsTable {
  id: Generated<string>;
  organization_id: string;
  name: string;
  entity_type: RiskEntityType;
  members: Generated<string[]>;
  threshold: number | null;
  excluded: Generated<boolean>;
  created_by: string | null;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface EntityRiskResetsTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string | null;
  entity_type: RiskEntityType;
  entity_value: string;
  reset_at: Generated<Timestamp>;
  reset_by: string | null;
  reason: Generated<string | null>;
}

export interface OrganizationDetectionSettingsTable {
  organization_id: string;
  user_risk_enabled: Generated<boolean>;
  user_risk_enabled_by: string | null;
  user_risk_enabled_at: Timestamp | null;
  trusted_ips: Generated<string[]>;
  /** NULL: the score of addresses and hosts opens no incident. */
  entity_risk_enabled_at: Generated<Timestamp | null>;
  /** Last detection the recovery job of the risk score has looked at. */
  risk_swept_until: Generated<Timestamp | null>;
  risk_swept_id: Generated<string | null>;
  updated_at: Generated<Timestamp>;
}

export interface ExternalIncidentsTable {
  id: Generated<string>;
  organization_id: string;
  project_id: string;
  receiver_id: string;
  external_key: string;
  /** NULL: a resolution that came before its opening. */
  incident_id: string | null;
  source_status: 'open' | 'resolved';
  episode_started_at: Timestamp | null;
  collected: Generated<boolean>;
  resolved_at: Timestamp | null;
  last_received_at: Timestamp;
  notice_pending: Generated<boolean>;
  created_at: Generated<Timestamp>;
}
