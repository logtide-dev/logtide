// The words for every action the audit log records: one place, checked against the backend's list
// by audit-words.test.ts.
import type { AuditLogEntry } from '$lib/api/audit-log';

/**
 * What the actor did, to follow their name. `{a thing}` is the object of the action: it reads
 * "a thing" when the event has no name for it, and "thing Name" when it has.
 */
export const ACTION_WORDS: Record<string, string> = {
	'org.created': 'created {an organization}',
	'org.updated': 'updated the organization settings',
	'org.deleted': 'deleted {an organization}',
	'org.purged': 'permanently removed {a deleted organization}',
	'org.entitlements_updated': "changed the organization's limits",
	'org.retention_updated': 'changed how long data is kept',
	'org.ownership_transferred': 'transferred ownership of the organization',
	'project.created': 'created {a project}',
	'project.updated': 'updated {a project}',
	'project.trace_sampling_changed': 'changed the trace sampling of {a project}',
	'project.deleted': 'deleted {a project}',
	'project.soft_delete': 'deleted {a project}',
	'project.restored': 'restored {a project}',
	'project.hard_delete': 'permanently removed {a project}',
	'apikey.created': 'created {an API key}',
	'apikey.updated': 'updated {an API key}',
	'apikey.revoked': 'revoked {an API key}',
	'accesstoken.created': 'created {an access token}',
	'accesstoken.revoked': 'revoked {an access token}',
	'receiver.created': 'created {a webhook receiver}',
	'receiver.updated': 'updated {a webhook receiver}',
	'receiver.deleted': 'deleted {a webhook receiver}',
	'user.registered': 'registered an account',
	'user.email_verified': 'verified their email address',
	'user.password_reset_requested': 'asked to reset their password',
	'user.password_reset_completed': 'reset their password',
	'user.terms_accepted': 'accepted the terms',
	'user.created': 'created {a user}',
	'user.invited': 'invited {a person}',
	'user.invite_accepted': 'accepted an invitation',
	'user.invite_revoked': 'revoked an invitation',
	'user.invite_resent': 'sent an invitation again',
	'user.added': 'added {a member}',
	'user.password_cleared': "cleared a user's password",
	'user.removed': 'removed {a member}',
	'user.role_changed': 'changed the role of {a member}',
	'user.organization_limits_changed': 'changed the organization limit of {a user}',
	'user.left': 'left the organization',
	'user.disabled': 'disabled {a user}',
	'user.enabled': 'enabled {a user}',
	'user.password_reset': 'reset the password of {a user}',
	'user.profile_updated': 'updated their profile',
	'user.deleted': 'deleted their account',
	'user.identity_linked': 'linked a sign-in identity',
	'user.identity_unlinked': 'unlinked a sign-in identity',
	'rule.created': 'created {a rule}',
	'rule.updated': 'updated {a rule}',
	'rule.deleted': 'deleted {a rule}',
	'rule.enabled': 'turned on {a rule}',
	'rule.disabled': 'turned off {a rule}',
	'rule.imported': 'imported {a rule}',
	'detector.created': 'created {a detector}',
	'detector.updated': 'changed {a detector}',
	'detector.deleted': 'deleted {a detector}',
	'detector.known_place_changed': 'changed a known place of {a detector}',
	'detector.address_changed': 'changed the decision on an address of {a detector}',
	'detector.user_erased': "erased a user's stored sign-ins",
	'compliance.tags_changed': 'changed the rule tags of {a compliance framework}',
	'coverage.scope_changed': 'changed what coverage counts',
	'mapping.created': 'created {a mapping}',
	'mapping.updated': 'changed {a mapping}',
	'mapping.deleted': 'deleted {a mapping}',
	'rulesource.created': 'added {a rule source}',
	'rulesource.updated': 'changed {a rule source}',
	'rulesource.deleted': 'removed {a rule source}',
	'rulesource.sync_requested': 'asked to sync {a rule source}',
	'rulesource.synced': 'synced {a rule source}',
	'rulesource.sync_failed': 'could not sync {a rule source}',
	'rulesource.changes_accepted': 'accepted the changes of {a rule source}',
	'rulesource.changes_dismissed': 'dismissed the changes of {a rule source}',
	'pipeline.created': 'created {a pipeline}',
	'pipeline.updated': 'updated {a pipeline}',
	'pipeline.deleted': 'deleted {a pipeline}',
	'pipeline.imported': 'imported {a pipeline}',
	'aiprice.updated': 'set the price of {an AI model}',
	'aiprice.removed': 'removed the price of {an AI model}',
	'errorgroup.updated': 'updated {an error group}',
	'errorgroup.issue_created': 'created an issue from an error group',
	'errorgroup.issue_failed': 'could not create an issue from an error group',
	'errorgroup.issue_linked': 'linked an issue to an error group',
	'errorgroup.issue_unlinked': 'unlinked an issue from an error group',
	'detectionpack.enabled': 'turned on {a detection pack}',
	'dashboard.created': 'created {a dashboard}',
	'dashboard.updated': 'updated {a dashboard}',
	'dashboard.deleted': 'deleted {a dashboard}',
	'dashboard.imported': 'imported {a dashboard}',
	'search.created': 'saved {a search}',
	'search.updated': 'updated {a saved search}',
	'search.deleted': 'deleted {a saved search}',
	'channel.created': 'created {a notification destination}',
	'channel.updated': 'updated {a notification destination}',
	'channel.deleted': 'deleted {a notification destination}',
	'integration.created': 'added {an integration}',
	'integration.updated': 'updated {an integration}',
	'integration.deleted': 'removed {an integration}',
	'integration.reconnect_required': 'found that the connection needs renewing for {an integration}',
	'integration.destination_set': "set where a project's issues go",
	'integration.destination_removed': "removed where a project's issues go",
	'monitor.created': 'created {a monitor}',
	'monitor.updated': 'updated {a monitor}',
	'monitor.deleted': 'deleted {a monitor}',
	'maintenance.created': 'scheduled {a maintenance}',
	'maintenance.updated': 'changed {a maintenance}',
	'statuspage.config_updated': 'updated the status page settings',
	'statuspage.components_updated': 'updated the status page components',
	'statuspage.subscriber_removed': 'removed a status page subscriber',
	'digest.config_updated': 'updated the email digest',
	'digest.config_deleted': 'deleted the email digest',
	'digest.recipient_added': 'added a digest recipient',
	'digest.recipient_removed': 'removed a digest recipient',
	'digest.recipient_resubscribed': 'subscribed a digest recipient again',
	'webhook.delivery_replayed': 'sent a webhook delivery again',
	'auth.login_succeeded': 'signed in',
	'auth.login_failed': 'failed to sign in',
	'auth.session_revoked': 'ended a session',
	'auth.provider_created': 'added {a sign-in provider}',
	'auth.provider_updated': 'changed {a sign-in provider}',
	'auth.provider_deleted': 'removed {a sign-in provider}',
	'auth.providers_reordered': 'reordered the sign-in providers',
	'risk.enabled': 'turned on the entity score',
	'risk.disabled': 'turned off the entity score',
	'risk.users_enabled': 'turned on the user score',
	'risk.users_disabled': 'turned off the user score',
	'risk.reset': 'reset an entity score',
	'risk.group_created': 'created {an entity group}',
	'risk.group_updated': 'changed {an entity group}',
	'risk.group_deleted': 'deleted {an entity group}',
	'incident.created': 'created {an incident}',
	'incident.updated': 'updated {an incident}',
	'incident.merged': 'merged another incident into {an incident}',
	'incident.status_changed': 'changed the status of {an incident}',
	'incident.commented': 'commented on {an incident}',
	'incident.deleted': 'deleted {an incident}',
	'settings.updated': 'changed a system setting',
	'settings.reset': 'reset a system setting',
	'data.logs_searched': 'searched the logs',
	'data.logs_streamed': 'followed the logs live',
	'data.log_viewed': 'viewed a log',
	'data.log_context_viewed': 'viewed the logs around a log',
	'data.trace_viewed': 'viewed a trace',
	'data.stats_viewed': 'viewed log statistics',
	'data.top_services_viewed': 'viewed the top services',
	'data.top_errors_viewed': 'viewed the top errors',
	'data.services_listed': 'listed the services',
	'data.hostnames_listed': 'listed the hostnames',
	'data.sessions_listed': 'listed sessions',
	'data.session_events_viewed': 'viewed the events of a session',
	'data.exported': 'exported data',
	'data.deleted': 'deleted data',
	'ext.admin_action': 'ran an extension action',
};

/** `rule.*` covers three kinds of rule: the target type says which. */
const RULE_KINDS: Record<string, string> = {
	sigma_rule: '{a detection rule}',
	alert_rule: '{an alert rule}',
	pii_masking_rule: '{a masking rule}',
};

/** For an action without words here (an extension's, or an old row): "updated a dashboard". */
function fallbackWords(action: string): string {
	const [family, ...rest] = action.split('.');
	if (!rest.length) return `performed "${family.replace(/_/g, ' ')}"`;
	const [verb, ...more] = rest.join('_').split('_').reverse();
	const thing = [family, ...more.reverse()].join(' ');
	return `${verb} ${/^[aeiou]/.test(thing) ? 'an' : 'a'} ${thing}`;
}

const words = (action: string): string =>
	Object.prototype.hasOwnProperty.call(ACTION_WORDS, action) ? ACTION_WORDS[action] : fallbackWords(action);

/** The action on its own, for the filter: "Changed the status of an incident". */
export function actionLabel(action: string): string {
	const text = words(action).replace(/[{}]/g, '');
	return text.charAt(0).toUpperCase() + text.slice(1);
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The name of the thing acted on, when the event carries one. */
function thingName(entry: AuditLogEntry): string {
	const m = entry.metadata ?? {};
	if (entry.action.startsWith('aiprice.')) return text(m.model);
	if (entry.action.startsWith('compliance.')) return text(entry.resource_id);
	return text(m.name) || text(m.title) || text(m.targetEmail) || text(m.email) || text(m.field);
}

/** Where a change led, or what it was made of. */
function ending(entry: AuditLogEntry): string {
	const m = entry.metadata ?? {};
	const say = (v: unknown) => (typeof v === 'number' ? String(v) : text(v).replace(/_/g, ' '));
	switch (entry.action) {
		case 'incident.status_changed':
		case 'project.trace_sampling_changed': {
			const from = say(m.from);
			const to = say(m.to ?? m.status);
			return `${from ? ` from ${from}` : ''}${to ? ` to ${to}` : ''}`;
		}
		case 'user.role_changed':
			if (typeof m.is_admin === 'boolean') return m.is_admin ? ' to system admin' : ' to regular user';
			return text(m.role) ? ` to ${say(m.role)}` : '';
		case 'data.exported':
			return entry.resource_type === 'audit_log'
				? ' from the audit log'
				: entry.resource_type === 'incident'
					? ' from incidents'
					: '';
		case 'data.deleted':
			return m.scope === 'audit_retention' ? ' from the old audit log' : '';
		case 'settings.updated':
		case 'settings.reset':
			return entry.resource_id && entry.resource_id !== 'multiple' ? ` (${entry.resource_id})` : '';
		case 'ext.admin_action':
			return text(m.action) ? ` (${text(m.action)})` : '';
		default:
			return '';
	}
}

/** The sentence without its subject: "changed the status of incident Suspicious activity to resolved". */
export function actionPhrase(entry: AuditLogEntry): string {
	let phrase = words(entry.action);
	const kind = RULE_KINDS[entry.resource_type ?? ''];
	if (entry.action.startsWith('rule.') && kind) phrase = phrase.replace('{a rule}', kind);
	const name = thingName(entry);
	return (
		phrase.replace(/\{(a|an) ([^}]+)\}/, (_, article: string, thing: string) =>
			name ? `${thing} ${name}` : `${article} ${thing}`
		) + ending(entry)
	);
}

/** Who did it. `email` is set when the text is the person's name, for a tooltip. */
export function actorOf(entry: AuditLogEntry, names: Map<string, string>): { text: string; email?: string } {
	if (entry.actor_type === 'apiKey') {
		return { text: entry.actor_id ? `API key ${entry.actor_id.slice(0, 8)}` : 'An API key' };
	}
	if (entry.actor_type === 'system') return { text: 'The system' };
	const name = entry.user_id ? names.get(entry.user_id) : undefined;
	const email = entry.user_email ?? undefined;
	if (name) return { text: name, email };
	return { text: email ?? 'Someone' };
}
