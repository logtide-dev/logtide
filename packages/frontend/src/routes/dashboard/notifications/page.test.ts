import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

const api = vi.hoisted(() => ({
	getNotifications: vi.fn(),
	markAsRead: vi.fn(),
	markAllAsRead: vi.fn(),
	deleteNotification: vi.fn(),
	deleteAllNotifications: vi.fn(),
}));
vi.mock('$lib/api/notifications', () => ({
	NotificationsAPI: class {
		getNotifications = api.getNotifications;
		markAsRead = api.markAsRead;
		markAllAsRead = api.markAllAsRead;
		deleteNotification = api.deleteNotification;
		deleteAllNotifications = api.deleteAllNotifications;
	},
}));

import Page from './+page.svelte';
import { authStore } from '$lib/stores/auth';
import { goto } from '$app/navigation';
import { page } from '$app/state';

const item = {
	id: 'n1',
	userId: 'u1',
	type: 'alert',
	title: 'CPU high',
	message: 'web-1',
	read: false,
	organizationId: null,
	projectId: null,
	metadata: null,
	createdAt: new Date(),
};

describe('all notifications page', () => {
	beforeEach(() => {
		for (const fn of Object.values(api)) fn.mockReset();
		vi.mocked(goto).mockClear();
		api.getNotifications.mockResolvedValue({
			notifications: [item],
			total: 30,
			unreadCount: 1,
			newest: '2026-12-01T10:00:00.000Z',
		});
		authStore.setAuth({ id: 'u1', email: 'a@b.c', name: 'Ann' }, 'tok');
		(page as { url: URL }).url = new URL('http://localhost/dashboard/notifications');
	});

	it('reads filters and page from the URL', async () => {
		(page as { url: URL }).url = new URL('http://localhost/dashboard/notifications?type=alert&page=2');
		render(Page);

		await screen.findByText('CPU high');
		expect(api.getNotifications).toHaveBeenCalledWith(expect.objectContaining({ type: 'alert', offset: 25, limit: 25 }));
	});

	it('writes the page into the URL', async () => {
		render(Page);
		await fireEvent.click(await screen.findByRole('button', { name: 'Next' }));

		expect(goto).toHaveBeenCalledWith('/dashboard/notifications?page=2', expect.anything());
		await waitFor(() => expect(api.getNotifications).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 25 })));
	});

	it('confirms before deleting what the filters match', async () => {
		(page as { url: URL }).url = new URL('http://localhost/dashboard/notifications?type=alert');
		render(Page);
		await screen.findByText('CPU high');

		await fireEvent.click(screen.getByRole('button', { name: 'Delete all' }));
		const dialog = await screen.findByRole('alertdialog');
		expect(dialog.textContent).toContain('30 notifications that match the filters');
		expect(api.deleteAllNotifications).not.toHaveBeenCalled();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete all' }));

		await waitFor(() =>
			expect(api.deleteAllNotifications).toHaveBeenCalledWith({
				organizationId: undefined,
				type: 'alert',
				before: '2026-12-01T10:00:00.000Z',
			})
		);
	});

	it('cannot delete while the list is loading', async () => {
		render(Page);
		await screen.findByText('CPU high');
		api.getNotifications.mockReturnValue(new Promise(() => {}));

		await fireEvent.click(screen.getByRole('button', { name: 'Next' }));

		await waitFor(() => expect(screen.getByRole('button', { name: 'Delete all' })).toBeDisabled());
	});
});
