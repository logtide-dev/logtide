import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ACTION_WORDS, actionLabel, actionPhrase, actorOf } from './audit-words';
import type { AuditLogEntry } from '$lib/api/audit-log';

const source = readFileSync(resolve(process.cwd(), '../backend/src/modules/audit-log/actions.ts'), 'utf8');
const recorded = [...source.matchAll(/^\s*'([a-z]+\.[a-z_]+)':\s*'/gm)].map((m) => m[1]);

const entry = (over: Partial<AuditLogEntry>) =>
	({ actor_type: 'user', user_id: 'u1', user_email: 'o@x.io', metadata: null, resource_type: null, ...over }) as AuditLogEntry;

describe('audit words', () => {
	it('has words for every action the backend records', () => {
		expect(recorded.length).toBeGreaterThan(140);
		expect(recorded.filter((a) => !Object.prototype.hasOwnProperty.call(ACTION_WORDS, a))).toEqual([]);
	});

	it('names the thing when the event has it', () => {
		const metadata = { name: 'Suspicious activity', from: 'open', to: 'resolved' };
		expect(actionPhrase(entry({ action: 'incident.status_changed', metadata }))).toBe(
			'changed the status of incident Suspicious activity from open to resolved'
		);
		expect(actionPhrase(entry({ action: 'incident.status_changed' }))).toBe('changed the status of an incident');
		expect(actionPhrase(entry({ action: 'rule.updated', resource_type: 'alert_rule' }))).toBe('updated an alert rule');
	});

	it('makes words out of an action it does not know', () => {
		expect(actionLabel('dashboard.archived')).toBe('Archived a dashboard');
		expect(actionPhrase(entry({ action: 'invoice.line_added' }))).toBe('added an invoice line');
	});

	it('prefers the name of a person, keeping the email', () => {
		expect(actorOf(entry({}), new Map([['u1', 'Olivia Owner']]))).toEqual({ text: 'Olivia Owner', email: 'o@x.io' });
		expect(actorOf(entry({}), new Map())).toEqual({ text: 'o@x.io' });
	});
});
