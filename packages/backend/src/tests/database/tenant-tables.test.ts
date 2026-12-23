import { describe, it, expect } from 'vitest';
import { TENANT_TABLES, GLOBAL_TABLES, CHILD_TABLES, classifyTable } from '../../database/tenant-tables.js';

const ALL_TABLES = [
  'logs', 'users', 'sessions', 'organizations', 'organization_members',
  'organization_invitations', 'projects', 'api_keys', 'alert_rules', 'alert_history',
  'notifications', 'sigma_rules', 'traces', 'spans', 'logs_hourly_stats',
  'logs_daily_stats', 'logs_minute_stats', 'spans_hourly_stats', 'spans_daily_stats',
  'detection_events_hourly_stats', 'detection_events_daily_stats',
  'detection_events_rule_stats', 'user_onboarding', 'detection_events', 'incidents',
  'monitors', 'monitor_status', 'monitor_results', 'monitor_uptime_daily',
  'status_incidents', 'status_incident_updates', 'scheduled_maintenances',
  'incident_alerts', 'incident_comments', 'incident_history', 'exceptions',
  'stack_frames', 'sourcemaps', 'error_groups', 'user_identities', 'oidc_states',
  'system_settings', 'auth_providers', 'detection_pack_activations', 'log_identifiers',
  'identifier_patterns', 'notification_channels', 'alert_rule_channels',
  'sigma_rule_channels', 'monitor_channels', 'incident_channels', 'error_group_channels',
  'organization_default_channels', 'pii_masking_rules', 'organization_pii_salts', 'ai_prices', 'ai_price_overrides',
  'audit_log', 'metrics_hourly_stats', 'metrics_daily_stats', 'metrics',
  'metric_exemplars', 'custom_dashboards', 'log_pipelines', 'digest_configs',
  'digest_recipients', 'receivers', 'receiver_events', 'email_verification_tokens',
  'organization_creation_log', 'saved_searches', 'sigma_rule_exceptions', 'status_page_config',
  'status_page_subscribers', 'project_health_issues', 'project_notification_settings', 'project_health_state',
  'hardware_hosts', 'metric_catalog', 'metric_sources', 'metric_sources_state', 'metric_source_holes', 'domain_expiry_lookups', 'alert_metric_instances', 'alert_pending_notices', 'access_tokens', 'access_token_projects',
  'issue_integrations', 'project_issue_destinations', 'error_group_issues',
  'incident_grouping_keys', 'sigma_logsource_mappings', 'sigma_field_aliases',
  'sigma_rule_overrides', 'sigma_sync_runs', 'sigma_sync_entries', 'sigma_rule_readiness', 'sigma_readiness_state', 'sigma_service_facts',
  'test_detections', 'sigma_rule_samples', 'sigma_rule_versions', 'sigma_repositories',
  'sigma_sync_changes', 'sigma_rule_compliance_tags',
  'sigmahq_releases',
  'detectors', 'detector_logins', 'detector_known_places', 'detector_addresses', 'service_volume_windows', 'service_volume_states', 'external_rules',
  'entity_groups', 'entity_risk_resets', 'organization_detection_settings', 'external_incidents',
];

describe('tenant-tables manifest', () => {
  it('classifies every table exactly once', () => {
    for (const t of ALL_TABLES) {
      const count = [TENANT_TABLES.has(t), GLOBAL_TABLES.has(t), CHILD_TABLES.has(t)].filter(Boolean).length;
      expect(count, `table "${t}" must be in exactly one category`).toBe(1);
    }
  });

  it('has no unknown tables in any set', () => {
    const known = new Set(ALL_TABLES);
    for (const t of [...TENANT_TABLES, ...GLOBAL_TABLES, ...CHILD_TABLES]) {
      expect(known.has(t), `"${t}" is categorized but not in ALL_TABLES`).toBe(true);
    }
  });

  it('classifyTable returns the right category', () => {
    expect(classifyTable('logs')).toBe('tenant');
    expect(classifyTable('users')).toBe('global');
    expect(classifyTable('incident_comments')).toBe('child');
    expect(classifyTable('status_page_config')).toBe('tenant');
    expect(classifyTable('status_page_subscribers')).toBe('tenant');
    expect(classifyTable('does_not_exist')).toBe('unknown');
  });
});
