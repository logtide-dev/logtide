import type { AuditCategory } from '../../database/types.js';

/**
 * Canonical audit action namespace (issue #217).
 * One entry per security-relevant action; the value is the category the
 * action belongs to. Action names are `family.verb`. Adding an action here
 * is the ONLY way to make it recordable: typos fail to compile at callsites.
 */
export const AUDIT_ACTIONS = {
  // organizations
  'org.created': 'config_change',
  'org.updated': 'config_change',
  'org.deleted': 'data_modification',
  'org.purged': 'data_modification',
  'org.entitlements_updated': 'config_change',
  'org.retention_updated': 'config_change',
  'org.ownership_transferred': 'user_management',
  // projects
  'project.created': 'config_change',
  'project.updated': 'config_change',
  'project.trace_sampling_changed': 'config_change',
  'project.deleted': 'data_modification',
  'project.soft_delete': 'data_modification',
  'project.restored': 'data_modification',
  'project.hard_delete': 'data_modification',
  // api keys
  'apikey.created': 'config_change',
  'apikey.updated': 'config_change',
  'apikey.revoked': 'config_change',
  // access tokens (MCP endpoint)
  'accesstoken.created': 'config_change',
  'accesstoken.revoked': 'config_change',
  // inbound webhook receivers (#155)
  'receiver.created': 'config_change',
  'receiver.updated': 'config_change',
  'receiver.deleted': 'config_change',
  // users and membership
  'user.registered': 'user_management',
  'user.email_verified': 'user_management',
  'user.password_reset_requested': 'user_management',
  'user.password_reset_completed': 'user_management',
  'user.terms_accepted': 'user_management',
  'user.created': 'user_management',
  'user.invited': 'user_management',
  'user.invite_accepted': 'user_management',
  'user.invite_revoked': 'user_management',
  'user.invite_resent': 'user_management',
  'user.added': 'user_management',
  'user.password_cleared': 'user_management',
  'user.removed': 'user_management',
  'user.role_changed': 'user_management',
  'user.organization_limits_changed': 'user_management',
  'user.left': 'user_management',
  'user.disabled': 'user_management',
  'user.enabled': 'user_management',
  'user.password_reset': 'user_management',
  'user.profile_updated': 'user_management',
  'user.deleted': 'user_management',
  'user.identity_linked': 'user_management',
  'user.identity_unlinked': 'user_management',
  // detection / alerting / masking rules (target.type disambiguates:
  // sigma_rule | alert_rule | pii_masking_rule)
  'rule.created': 'config_change',
  'rule.updated': 'config_change',
  'rule.deleted': 'config_change',
  'rule.enabled': 'config_change',
  'rule.disabled': 'config_change',
  'rule.imported': 'config_change',
  // detectors (impossible travel, log volume) and what analysts decide about them
  'detector.created': 'config_change',
  'detector.updated': 'config_change',
  'detector.deleted': 'config_change',
  'detector.known_place_changed': 'config_change',
  'detector.address_changed': 'config_change',
  'detector.user_erased': 'data_modification',
  // how services map to Sigma logsources (target.type logsource_mapping | field_alias)
  'compliance.tags_changed': 'config_change',
  'coverage.scope_changed': 'config_change',
  'mapping.created': 'config_change',
  'mapping.updated': 'config_change',
  'mapping.deleted': 'config_change',
  // where rules come from: git repositories and SigmaHQ (target.type rule_source)
  'rulesource.created': 'config_change',
  'rulesource.updated': 'config_change',
  'rulesource.deleted': 'config_change',
  'rulesource.sync_requested': 'config_change',
  'rulesource.synced': 'config_change',
  'rulesource.sync_failed': 'config_change',
  'rulesource.changes_accepted': 'config_change',
  'rulesource.changes_dismissed': 'config_change',
  // log pipelines
  'pipeline.created': 'config_change',
  'pipeline.updated': 'config_change',
  'pipeline.deleted': 'config_change',
  'pipeline.imported': 'config_change',
  // AI model prices set by an organization
  'aiprice.updated': 'config_change',
  'aiprice.removed': 'config_change',
  // error groups
  'errorgroup.updated': 'config_change',
  'errorgroup.issue_created': 'config_change',
  'errorgroup.issue_failed': 'config_change',
  'errorgroup.issue_linked': 'config_change',
  'errorgroup.issue_unlinked': 'config_change',
  // detection packs
  'detectionpack.enabled': 'config_change',
  // custom dashboards
  'dashboard.created': 'config_change',
  'dashboard.updated': 'config_change',
  'dashboard.deleted': 'config_change',
  'dashboard.imported': 'config_change',
  // saved log searches (target.type saved_search)
  'search.created': 'config_change',
  'search.updated': 'config_change',
  'search.deleted': 'config_change',
  // notification channels
  'channel.created': 'config_change',
  'channel.updated': 'config_change',
  'channel.deleted': 'config_change',
  // issue trackers
  'integration.created': 'config_change',
  'integration.updated': 'config_change',
  'integration.deleted': 'config_change',
  'integration.reconnect_required': 'config_change',
  'integration.destination_set': 'config_change',
  'integration.destination_removed': 'config_change',
  // uptime monitors (REST routes and MCP write tools) and scheduled maintenances
  'monitor.created': 'config_change',
  'monitor.updated': 'config_change',
  'monitor.deleted': 'config_change',
  'maintenance.created': 'config_change',
  'maintenance.updated': 'config_change',
  // public status page admin writes
  'statuspage.config_updated': 'config_change',
  'statuspage.components_updated': 'config_change',
  'statuspage.subscriber_removed': 'data_modification',
  // email digest reports (#154)
  'digest.config_updated': 'config_change',
  'digest.config_deleted': 'config_change',
  'digest.recipient_added': 'config_change',
  'digest.recipient_removed': 'config_change',
  'digest.recipient_resubscribed': 'config_change',
  // webhooks
  'webhook.delivery_replayed': 'config_change',
  // auth
  'auth.login_succeeded': 'user_management',
  'auth.login_failed': 'user_management',
  'auth.session_revoked': 'user_management',
  'auth.provider_created': 'config_change',
  'auth.provider_updated': 'config_change',
  'auth.provider_deleted': 'config_change',
  'auth.providers_reordered': 'config_change',
  // risk score of entities
  'risk.enabled': 'config_change',
  'risk.disabled': 'config_change',
  'risk.users_enabled': 'config_change',
  'risk.users_disabled': 'config_change',
  'risk.reset': 'config_change',
  'risk.group_created': 'config_change',
  'risk.group_updated': 'config_change',
  'risk.group_deleted': 'config_change',
  // incidents
  'incident.created': 'config_change',
  'incident.updated': 'config_change',
  'incident.merged': 'config_change',
  'incident.status_changed': 'config_change',
  'incident.commented': 'config_change',
  'incident.deleted': 'data_modification',
  // system settings
  'settings.updated': 'config_change',
  'settings.reset': 'config_change',
  // data access and lifecycle
  'data.logs_searched': 'log_access',
  'data.logs_streamed': 'log_access',
  'data.log_viewed': 'log_access',
  'data.log_context_viewed': 'log_access',
  'data.trace_viewed': 'log_access',
  'data.stats_viewed': 'log_access',
  'data.top_services_viewed': 'log_access',
  'data.top_errors_viewed': 'log_access',
  'data.services_listed': 'log_access',
  'data.hostnames_listed': 'log_access',
  'data.sessions_listed': 'log_access',
  'data.session_events_viewed': 'log_access',
  'data.exported': 'log_access',
  'data.deleted': 'data_modification',
  // extensions (metadata.extension + metadata.action name the real action)
  'ext.admin_action': 'config_change',
} as const satisfies Record<string, AuditCategory>;

export type AuditAction = keyof typeof AUDIT_ACTIONS;

export function categoryFor(action: AuditAction): AuditCategory {
  return AUDIT_ACTIONS[action];
}

export function isAuditAction(value: string): value is AuditAction {
  return Object.prototype.hasOwnProperty.call(AUDIT_ACTIONS, value);
}
