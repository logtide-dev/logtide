import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

const api = vi.hoisted(() => ({
	getNotifications: vi.fn(),
	mark: vi.fn(),
	markAllAsRead: vi.fn(),
	deleteNotifications: vi.fn(),
	deleteAllNotifications: vi.fn(),
}));
vi.mock('$lib/api/notifications', () => ({
	NotificationsAPI: class {
		getNotifications = api.getNotifications;
		mark = api.mark;
		markAllAsRead = api.markAllAsRead;
		deleteNotifications = api.deleteNotifications;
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

const openMore = () => fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
async function chooseMore(name: string) {
	await openMore();
	await fireEvent.click(await screen.findByRole('menuitem', { name }));
}

describe('all notifications page', () => {
	beforeEach(() => {
		for (const fn of Object.values(api)) fn.mockReset();
		vi.mocked(goto).mockClear();
		api.getNotifications.mockResolvedValue({
			notifications: [item],
			total: 30,
			matchingUnread: 1,
			unreadCount: 5,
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

	it('gives the title a line of its own on a phone', async () => {
		render(Page);
		const title = await screen.findByText('CPU high');
		expect(title.className).toContain('max-md:basis-full');
		expect(title.closest('[data-title-line]')?.className).toContain('max-md:flex-wrap');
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

		await chooseMore('Delete matching...');
		const dialog = await screen.findByRole('alertdialog');
		expect(dialog.textContent).toContain('30 notifications that match the filters');
		expect(api.deleteAllNotifications).not.toHaveBeenCalled();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete matching' }));

		await waitFor(() =>
			expect(api.deleteAllNotifications).toHaveBeenCalledWith({
				organizationId: undefined,
				type: 'alert',
				unreadOnly: undefined,
				before: '2026-12-01T10:00:00.000Z',
			})
		);
	});

	it('cannot delete while the list is loading', async () => {
		render(Page);
		await screen.findByText('CPU high');
		api.getNotifications.mockReturnValue(new Promise(() => {}));

		await fireEvent.click(screen.getByRole('button', { name: 'Next' }));

		await waitFor(() => expect(screen.getByRole('button', { name: 'Mark all as read' })).toBeDisabled());
		await openMore();
		expect(await screen.findByRole('menuitem', { name: 'Delete all...' })).toHaveAttribute('aria-disabled', 'true');
	});

	const at = (query: string) => ((page as { url: URL }).url = new URL(`http://localhost/dashboard/notifications${query}`));

	it('counts what is listed and what is unread among it', async () => {
		render(Page);
		await screen.findByText('CPU high');
		expect(screen.getByTestId('list-count')).toHaveTextContent('30 notifications, 1 unread');
		expect(screen.getByRole('heading', { name: 'Today' })).toBeInTheDocument();
		expect(screen.queryByRole('combobox', { name: 'Filter by organization' })).toBeNull();
	});

	it('can show only the unread ones', async () => {
		render(Page);
		await screen.findByText('CPU high');
		await fireEvent.click(screen.getByRole('button', { name: 'Unread' }));

		expect(goto).toHaveBeenCalledWith('/dashboard/notifications?unread=1', expect.anything());
		await waitFor(() => expect(api.getNotifications).toHaveBeenLastCalledWith(expect.objectContaining({ unreadOnly: true })));
	});

	it('deletes only the unread ones from the unread view, and says so', async () => {
		at('?unread=1');
		render(Page);
		await screen.findByText('CPU high');
		await chooseMore('Delete all unread...');
		const dialog = await screen.findByRole('alertdialog');
		expect(dialog.textContent).toContain('30 unread notifications');
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete all' }));

		await waitFor(() => expect(api.deleteAllNotifications).toHaveBeenCalledWith(expect.objectContaining({ unreadOnly: true })));
	});

	it('marks as read only what the filters match, and says so', async () => {
		at('?type=alert');
		render(Page);
		await screen.findByText('CPU high');
		expect(screen.queryByRole('button', { name: 'Mark all as read' })).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: 'Mark matching as read' }));

		expect(api.markAllAsRead).toHaveBeenCalledWith({
			organizationId: undefined,
			type: 'alert',
			before: '2026-12-01T10:00:00.000Z',
		});
	});

	it('marks a single one as read or unread', async () => {
		api.getNotifications.mockResolvedValue({
			notifications: [item, { ...item, id: 'n2', title: 'Old', read: true }],
			total: 2,
			matchingUnread: 1,
			unreadCount: 1,
			newest: null,
		});
		render(Page);
		await fireEvent.click(await screen.findByRole('button', { name: 'Mark as read: CPU high' }));
		expect(api.mark).toHaveBeenLastCalledWith(['n1'], true);
		await fireEvent.click(screen.getByRole('button', { name: 'Mark as unread: Old' }));
		expect(api.mark).toHaveBeenLastCalledWith(['n2'], false);
	});

	it('acts on the selected ones, and asks before deleting them', async () => {
		render(Page);
		await screen.findByText('CPU high');
		await fireEvent.click(screen.getByRole('checkbox', { name: 'Select CPU high' }));
		expect(screen.getByTestId('list-count')).toHaveTextContent('1 selected');
		await fireEvent.click(screen.getByRole('button', { name: 'Mark as read' }));
		expect(api.mark).toHaveBeenCalledWith(['n1'], true);

		await waitFor(() => expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled());
		await fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
		const dialog = await screen.findByRole('alertdialog');
		expect(api.deleteNotifications).not.toHaveBeenCalled();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
		await waitFor(() => expect(api.deleteNotifications).toHaveBeenCalledWith(['n1']));
	});
});
