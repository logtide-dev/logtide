import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import type { Notification } from '$lib/api/notifications';
import { displayPreferences } from '$lib/stores/display-preferences';
import { groupByDay, groupRepeats, notificationTone } from './notifications';

const item = (id: string, over: Partial<Notification> = {}): Notification => ({
	id,
	userId: 'u1',
	type: 'alert',
	title: 'RangeError',
	message: 'm',
	read: false,
	organizationId: 'o1',
	projectId: 'p1',
	metadata: null,
	createdAt: new Date('2026-12-22T10:00:00Z'),
	...over,
});

const ids = (groups: { id: string }[][]) => groups.map((g) => g.map((n) => n.id).join(''));

describe('repeated notifications', () => {
	it('join only when they follow each other with the same title, project and state', () => {
		const list = [
			item('a'),
			item('b'),
			item('c', { title: 'TypeError' }),
			item('d'),
			item('e', { projectId: 'p2' }),
			item('f', { projectId: 'p2', read: true }),
		];
		expect(ids(groupRepeats(list))).toEqual(['ab', 'c', 'd', 'e', 'f']);
	});
});

describe('days of notifications', () => {
	const before = displayPreferences.get();
	afterEach(() => displayPreferences.set(before));

	it('are cut in the time zone of the viewer', () => {
		const now = new Date('2026-12-22T20:00:00Z');
		const list = [
			item('a', { createdAt: new Date('2026-12-22T01:00:00Z') }),
			item('b', { createdAt: new Date('2026-12-21T23:30:00Z') }),
			item('c', { createdAt: new Date('2026-12-20T12:00:00Z') }),
		];
		const shape = () => groupByDay(list, now).map((d) => `${d.label}: ${d.items.map((n) => n.id).join('')}`);

		displayPreferences.set({ ...before, timeZone: 'UTC' });
		expect(shape()).toEqual(['Today: a', 'Yesterday: b', 'Dec 20, 2026: c']);
		displayPreferences.set({ ...before, timeZone: 'Europe/Rome' });
		expect(shape()).toEqual(['Today: ab', 'Dec 20, 2026: c']);
	});
});

describe('icon colour', () => {
	it('follows the severity, and an alert without one is serious', () => {
		expect(notificationTone(item('a', { metadata: { severity: 'medium' } }))).toBe('text-warning-text');
		expect(notificationTone(item('a'))).toBe('text-destructive-text');
		expect(notificationTone(item('a', { type: 'system' }))).toBe('text-muted-foreground');
	});
});
