import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

const api = vi.hoisted(() => ({
	getSummary: vi.fn(),
	getNotifications: vi.fn(),
	markAsRead: vi.fn(),
	markAllAsRead: vi.fn(),
	deleteNotification: vi.fn(),
	deleteAllNotifications: vi.fn(),
}));
vi.mock('$lib/api/notifications', () => ({
	NotificationsAPI: class {
		getSummary = api.getSummary;
		getNotifications = api.getNotifications;
		markAsRead = api.markAsRead;
		markAllAsRead = api.markAllAsRead;
		deleteNotification = api.deleteNotification;
		deleteAllNotifications = api.deleteAllNotifications;
	},
}));

import Bell from './NotificationBell.svelte';
import { authStore } from '$lib/stores/auth';

const item = (id: string) => ({
	id,
	userId: 'u1',
	type: 'alert' as const,
	title: `Title ${id}`,
	message: 'm',
	read: false,
	organizationId: null,
	projectId: null,
	metadata: null,
	createdAt: new Date(),
});

function setHidden(hidden: boolean) {
	Object.defineProperty(document, 'visibilityState', { configurable: true, value: hidden ? 'hidden' : 'visible' });
	document.dispatchEvent(new Event('visibilitychange'));
}

describe('notification bell', () => {
	beforeEach(() => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		for (const fn of Object.values(api)) fn.mockReset();
		api.getNotifications.mockResolvedValue({ notifications: [item('n1')], unreadCount: 1, total: 1 });
		api.getSummary.mockResolvedValue({ unreadCount: 1, latestUnreadId: 'n1' });
		authStore.setAuth({ id: 'u1', email: 'a@b.c', name: 'Ann' }, 'tok');
	});

	afterEach(() => {
		setHidden(false);
		vi.useRealTimers();
		authStore.clearAuth();
	});

	it('asks for the summary only, and reloads the list when something changed', async () => {
		render(Bell);
		await screen.findByRole('button', { name: 'Notifications, 1 unread' });

		await vi.advanceTimersByTimeAsync(75_000);
		expect(api.getSummary).toHaveBeenCalled();
		expect(api.getNotifications).toHaveBeenCalledTimes(1);

		api.getSummary.mockResolvedValue({ unreadCount: 2, latestUnreadId: 'n2' });
		api.getNotifications.mockResolvedValue({ notifications: [item('n2'), item('n1')], unreadCount: 2, total: 2 });
		await vi.advanceTimersByTimeAsync(75_000);

		await screen.findByRole('button', { name: 'Notifications, 2 unread' });
		expect(screen.getByRole('status').textContent).toContain('2 unread notifications');
	});

	it('does not poll while the tab is hidden', async () => {
		render(Bell);
		await screen.findByRole('button', { name: 'Notifications, 1 unread' });
		setHidden(true);

		await vi.advanceTimersByTimeAsync(600_000);

		expect(api.getSummary).not.toHaveBeenCalled();
		setHidden(false);
		await waitFor(() => expect(api.getSummary).toHaveBeenCalledTimes(1));
	});

	it('asks one thing at a time', async () => {
		api.getSummary.mockReturnValue(new Promise(() => {}));
		render(Bell);
		await screen.findByRole('button', { name: 'Notifications, 1 unread' });

		await vi.advanceTimersByTimeAsync(300_000);

		expect(api.getSummary).toHaveBeenCalledTimes(1);
	});

	it('stops asking once the session is refused', async () => {
		api.getSummary.mockRejectedValue(Object.assign(new Error('Unauthorized'), { status: 401 }));
		render(Bell);
		await screen.findByRole('button', { name: 'Notifications, 1 unread' });

		await vi.advanceTimersByTimeAsync(300_000);

		expect(api.getSummary).toHaveBeenCalledTimes(1);
	});

	it('loads the list again when the first try after a change failed', async () => {
		render(Bell);
		await screen.findByRole('button', { name: 'Notifications, 1 unread' });
		api.getSummary.mockResolvedValue({ unreadCount: 1, latestUnreadId: 'n2' });
		api.getNotifications.mockRejectedValueOnce(new Error('boom'));

		await vi.advanceTimersByTimeAsync(75_000);
		await vi.advanceTimersByTimeAsync(75_000);

		expect(api.getNotifications).toHaveBeenCalledTimes(3);
	});

	it('forgets the previous user at once on logout', async () => {
		render(Bell);
		await screen.findByRole('button', { name: 'Notifications, 1 unread' });

		authStore.clearAuth();

		await screen.findByRole('button', { name: 'Notifications' });
	});
});

describe('notification bell when the list cannot be loaded', () => {
	beforeEach(() => {
		for (const fn of Object.values(api)) fn.mockReset();
		api.getNotifications.mockRejectedValue(new Error('boom'));
		authStore.setAuth({ id: 'u1', email: 'a@b.c', name: 'Ann' }, 'tok');
	});
	afterEach(() => authStore.clearAuth());

	it('says so in the menu instead of "No notifications"', async () => {
		render(Bell);
		await fireEvent.keyDown(screen.getByRole('button', { name: 'Notifications' }), { key: 'Enter' });
		expect(await screen.findByText('Could not load notifications')).toBeInTheDocument();
		expect(screen.queryByText('No notifications')).toBeNull();
		expect(screen.getByRole('menuitem', { name: 'Try again' })).toBeInTheDocument();
	});
});
