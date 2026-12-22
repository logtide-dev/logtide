import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

const api = vi.hoisted(() => ({
	getSummary: vi.fn(),
	getNotifications: vi.fn(),
	mark: vi.fn(),
	markAllAsRead: vi.fn(),
	deleteNotifications: vi.fn(),
	deleteAllNotifications: vi.fn(),
}));
vi.mock('$lib/api/notifications', () => ({
	NotificationsAPI: class {
		getSummary = api.getSummary;
		getNotifications = api.getNotifications;
		mark = api.mark;
		markAllAsRead = api.markAllAsRead;
		deleteNotifications = api.deleteNotifications;
		deleteAllNotifications = api.deleteAllNotifications;
	},
}));

import Bell from './NotificationBell.svelte';
import { authStore } from '$lib/stores/auth';
import { organizationStore } from '$lib/stores/organization';
import { goto } from '$app/navigation';
import { announceChange } from '$lib/utils/notifications';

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

	it('says so in the panel instead of "No notifications"', async () => {
		render(Bell);
		await fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
		expect(await screen.findByText('Could not load notifications')).toBeInTheDocument();
		expect(screen.queryByText('No notifications yet')).toBeNull();
		expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
	});
});

describe('the panel of the bell', () => {
	/** What the server has; the calls below change it as the real one does. */
	let stored: (ReturnType<typeof item> & { read: boolean })[];

	beforeEach(() => {
		for (const fn of Object.values(api)) fn.mockReset();
		vi.mocked(goto).mockClear();
		stored = [item('n3'), item('n2'), { ...item('n1'), read: true }];
		api.getNotifications.mockImplementation(async ({ unreadOnly }: { unreadOnly?: boolean }) => ({
			notifications: stored.filter((n) => !unreadOnly || !n.read),
			unreadCount: stored.filter((n) => !n.read).length,
			total: stored.length,
			newest: '2026-12-22T10:00:00.000Z',
		}));
		api.getSummary.mockResolvedValue({ unreadCount: 2, latestUnreadId: 'n3' });
		api.mark.mockImplementation(async (ids: string[], read: boolean) => {
			stored = stored.map((n) => (ids.includes(n.id) ? { ...n, read } : n));
		});
		api.markAllAsRead.mockImplementation(async () => {
			stored = stored.map((n) => ({ ...n, read: true }));
		});
		api.deleteNotifications.mockImplementation(async (ids: string[]) => {
			stored = stored.filter((n) => !ids.includes(n.id));
		});
		authStore.setAuth({ id: 'u1', email: 'a@b.c', name: 'Ann' }, 'tok');
	});
	afterEach(() => {
		authStore.clearAuth();
		organizationStore.setOrganizations([]);
	});

	async function openPanel(name = 'Notifications, 2 unread') {
		render(Bell);
		await fireEvent.click(await screen.findByRole('button', { name }));
		return within(await screen.findByRole('dialog', { name: 'Notifications' }));
	}

	it('opens on the unread ones, and "All" shows the others too', async () => {
		const panel = await openPanel();
		expect(panel.getByRole('tab', { name: 'Unread' })).toHaveAttribute('aria-selected', 'true');
		expect(await panel.findByText('Title n3')).toBeInTheDocument();
		expect(panel.queryByText('Title n1')).toBeNull();

		await fireEvent.click(panel.getByRole('tab', { name: 'All' }));
		expect(await panel.findByText('Title n1')).toBeInTheDocument();
	});

	it('opens on "All" when nothing is unread, with nothing to mark', async () => {
		stored = stored.map((n) => ({ ...n, read: true }));
		const panel = await openPanel('Notifications');
		expect(panel.getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'true');
		expect(panel.getByRole('button', { name: 'Mark all as read' })).toBeDisabled();

		await fireEvent.click(panel.getByRole('tab', { name: 'Unread' }));
		expect(await panel.findByText('You are all caught up')).toBeInTheDocument();
	});

	it('marks all as read at once, only up to what was loaded', async () => {
		const panel = await openPanel();
		await panel.findByText('Title n3');
		let finish = () => {};
		api.markAllAsRead.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));

		await fireEvent.click(panel.getByRole('button', { name: 'Mark all as read' }));

		expect(api.markAllAsRead).toHaveBeenCalledWith({ before: '2026-12-22T10:00:00.000Z' });
		expect(document.querySelector('[data-popover-trigger]')).toHaveAccessibleName('Notifications');
		expect(panel.queryAllByText('Unread:', { exact: false })).toHaveLength(0);

		stored = stored.map((n) => ({ ...n, read: true }));
		finish();
		expect(await panel.findByText('You are all caught up')).toBeInTheDocument();
	});

	it('undoes "mark all as read" when it fails', async () => {
		const panel = await openPanel();
		await panel.findByText('Title n3');
		api.markAllAsRead.mockRejectedValue(new Error('boom'));
		api.getNotifications.mockRejectedValue(new Error('boom'));

		await fireEvent.click(panel.getByRole('button', { name: 'Mark all as read' }));

		await waitFor(() =>
			expect(document.querySelector('[data-popover-trigger]')).toHaveAccessibleName('Notifications, 2 unread')
		);
		expect(panel.getAllByText('Unread:', { exact: false })).toHaveLength(2);
	});

	it('marks and deletes one from its row, and keeps the focus in the panel', async () => {
		const panel = await openPanel();
		const mark = await panel.findByRole('button', { name: 'Mark as read: Title n3' });
		mark.focus();
		await fireEvent.click(mark);
		expect(api.mark).toHaveBeenCalledWith(['n3'], true);
		await waitFor(() => expect(panel.queryByText('Title n3')).toBeNull());
		await waitFor(() => expect(document.activeElement).toHaveTextContent('Title n2'));

		await fireEvent.click(panel.getByRole('button', { name: 'Delete: Title n2' }));
		expect(api.deleteNotifications).toHaveBeenCalledWith(['n2']);
		expect(await panel.findByText('You are all caught up')).toBeInTheDocument();
	});

	it('joins the same ones in a row, and acts on all of them', async () => {
		stored = ['a', 'b', 'c'].map((id) => ({ ...item(id), title: 'RangeError' }));
		const panel = await openPanel('Notifications, 3 unread');
		expect(await panel.findByText('3 times')).toBeInTheDocument();

		await fireEvent.click(panel.getByRole('button', { name: 'Mark as read: RangeError' }));
		expect(api.mark).toHaveBeenCalledWith(['a', 'b', 'c'], true);
	});

	it('opens a notification, marks it as read and closes', async () => {
		stored[0] = { ...stored[0], metadata: { link: '/dashboard/errors/1' } as never };
		const panel = await openPanel();
		await fireEvent.click(await panel.findByText('Title n3'));

		expect(goto).toHaveBeenCalledWith('/dashboard/errors/1');
		expect(api.mark).toHaveBeenCalledWith(['n3'], true);
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	});

	it('names the organization only to a person with more than one', async () => {
		stored = [{ ...item('n1'), organizationName: 'Acme', projectName: 'shop' } as never];
		const panel = await openPanel('Notifications, 1 unread');
		expect(await panel.findByText('shop')).toBeInTheDocument();

		organizationStore.setOrganizations([{ id: 'o1', name: 'Acme' }, { id: 'o2', name: 'Other' }] as never);
		expect(await panel.findByText('Acme / shop')).toBeInTheDocument();
	});

	it('takes the focus itself, closes with Escape and offers no "delete all"', async () => {
		const panel = await openPanel();
		await waitFor(() => expect(screen.getByRole('dialog')).toHaveFocus());
		expect(panel.queryByText(/delete all/i)).toBeNull();
		expect(panel.getByRole('link', { name: 'See all notifications' })).toHaveAttribute('href', '/dashboard/notifications');
		expect(panel.getByRole('link', { name: 'Notification settings' })).toBeInTheDocument();

		await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	});

	it('follows what is changed on the notifications page', async () => {
		render(Bell);
		await screen.findByRole('button', { name: 'Notifications, 2 unread' });
		stored = [];
		announceChange('page');
		await screen.findByRole('button', { name: 'Notifications' });
	});
});
