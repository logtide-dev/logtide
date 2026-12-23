/**
 * Tables scoped to a tenant: every query/update/delete MUST filter by
 * organization_id and/or project_id.
 */
export const TENANT_TABLES = new Set<string>([
  'logs', 'api_keys', 'alert_rules', 'alert_history', 'alert_metric_instances', 'alert_pending_notices', 'notifications',
  'sigma_rules', 'traces', 'spans', 'logs_hourly_stats', 'logs_daily_stats', 'logs_minute_stats',
  'spans_hourly_stats', 'spans_daily_stats', 'detection_events_hourly_stats',
  'detection_events_daily_stats', 'detection_events_rule_stats', 'detection_events',
  'incidents', 'monitors', 'monitor_results', 'monitor_uptime_daily',
  'status_incidents', 'scheduled_maintenances', 'exceptions', 'sourcemaps',
  'error_groups', 'detection_pack_activations', 'log_identifiers',
  'identifier_patterns', 'notification_channels', 'organization_default_channels',
  'pii_masking_rules', 'organization_pii_salts', 'audit_log', 'metrics_hourly_stats',
  'metrics_daily_stats', 'metrics', 'metric_exemplars', 'custom_dashboards',
  'log_pipelines', 'digest_configs', 'digest_recipients', 'projects',
  'receivers',
  'saved_searches', 'sigma_rule_exceptions', 'status_page_config', 'status_page_subscribers',
  'project_health_issues', 'project_notification_settings', 'project_health_state',
  'hardware_hosts', 'metric_catalog', 'metric_sources', 'access_tokens', 'ai_price_overrides',
  'issue_integrations', 'project_issue_destinations', 'error_group_issues',
  'incident_grouping_keys', 'sigma_logsource_mappings', 'sigma_field_aliases',
  'sigma_rule_overrides', 'sigma_sync_runs', 'sigma_sync_entries', 'sigma_rule_readiness',
  'detectors', 'detector_logins', 'detector_known_places', 'detector_addresses', 'service_volume_windows', 'service_volume_states', 'external_rules',
  'entity_groups', 'entity_risk_resets', 'organization_detection_settings', 'external_incidents',
  'sigma_readiness_state', 'sigma_service_facts',
  'test_detections', 'sigma_rule_samples', 'sigma_rule_versions', 'sigma_repositories',
  'sigma_sync_changes', 'sigma_rule_compliance_tags',
]);

/**
 * Tables with no tenant column, scoped indirectly through a FK to a parent row.
 */
export const CHILD_TABLES = new Set<string>([
  'monitor_status', 'status_incident_updates', 'incident_alerts',
  'incident_comments', 'incident_history', 'stack_frames',
  'alert_rule_channels', 'sigma_rule_channels', 'monitor_channels',
  'incident_channels', 'error_group_channels', 'receiver_events', 'access_token_projects',
]);

/** Intentionally global tables (no tenant scope). */
export const GLOBAL_TABLES = new Set<string>([
  'users', 'sessions', 'organizations', 'organization_members',
  'organization_invitations', 'user_identities', 'oidc_states',
  'system_settings', 'auth_providers', 'user_onboarding',
  'email_verification_tokens', 'organization_creation_log', 'metric_sources_state', 'metric_source_holes',
  'domain_expiry_lookups', 'ai_prices',
  'sigmahq_releases',
]);

export type TableCategory = 'tenant' | 'child' | 'global' | 'unknown';

export function classifyTable(table: string): TableCategory {
  if (TENANT_TABLES.has(table)) return 'tenant';
  if (CHILD_TABLES.has(table)) return 'child';
  if (GLOBAL_TABLES.has(table)) return 'global';
  return 'unknown';
}
