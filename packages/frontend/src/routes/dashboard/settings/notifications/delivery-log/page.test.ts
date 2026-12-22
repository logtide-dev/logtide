import { chooseRowAction, openRowMenu } from '$lib/test-utils/row-menu';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

const deliveriesApi = vi.hoisted(() => ({
	listWebhookDeliveries: vi.fn(),
	replayWebhookDelivery: vi.fn(),
	getWebhookDelivery: vi.fn(),
}));
vi.mock('$lib/api/webhook-deliveries', () => deliveriesApi);

const channelsApi = vi.hoisted(() => ({
	list: vi.fn(),
	getDefaults: vi.fn(),
	setDefaults: vi.fn(),
	getOverrides: vi.fn(),
}));
vi.mock('$lib/api/notification-channels', () => ({ notificationChannelsAPI: channelsApi }));

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('$lib/stores/toast', () => ({ toastStore: toast }));

import Page from './+page.svelte';
import { goto } from '$app/navigation';
import { page } from '$app/state';
import { authStore } from '$lib/stores/auth';
import { organizationStore } from '$lib/stores/organization';
import { notificationChannelsStore } from '$lib/stores/notification-channels';

const baseOrg = {
	id: 'org-1',
	name: 'Acme',
	slug: 'acme',
	ownerId: 'user-1',
	role: 'owner' as const,
	retentionDays: 90,
	createdAt: new Date('2026-01-01T00:00:00.000Z'),
	updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

function delivery(id: string, status: string, extra: Record<string, unknown> = {}) {
	return {
		id,
		organizationId: 'org-1',
		eventType: 'monitor.status_changed',
		eventId: `evt-${id}`,
		url: 'https://hooks.slack.com/services/T0001/B0002/secretpart',
		status,
		attemptCount: 2,
		maxAttempts: 5,
		nextAttemptAt: null,
		lastError: null,
		metadata: { channelId: 'c1' },
		createdAt: '2026-08-10T10:00:00.000Z',
		updatedAt: '2026-08-10T10:00:00.000Z',
		...extra,
	};
}

describe('delivery log page', () => {
	beforeEach(() => {
		localStorage.clear();
		(page as { url: URL }).url = new URL('http://localhost/dashboard/settings/notifications/delivery-log');
		vi.mocked(goto).mockClear();
		for (const fn of Object.values(deliveriesApi)) fn.mockReset();
		for (const fn of Object.values(channelsApi)) fn.mockReset();
		toast.success.mockReset();
		toast.error.mockReset();
		channelsApi.list.mockResolvedValue([
			{
				id: 'c1',
				organizationId: 'org-1',
				name: 'Ops Slack',
				type: 'webhook',
				enabled: true,
				description: null,
				config: { url: 'https://hooks.slack.com/services/T0001/B0002/x' },
				createdBy: null,
				createdAt: '2026-08-10T00:00:00.000Z',
				updatedAt: '2026-08-10T00:00:00.000Z',
			},
		]);
		deliveriesApi.listWebhookDeliveries.mockResolvedValue([]);
		notificationChannelsStore.reset();
		authStore.setAuth({ id: 'user-1', email: 'a@b.c', name: 'Test User' }, 'token-1');
		organizationStore.clear();
	});

	it('offers Retry only on dead rows for an admin', async () => {
		deliveriesApi.listWebhookDeliveries.mockResolvedValue([
			delivery('d1', 'failed'),
			delivery('d2', 'dead'),
		]);
		organizationStore.setCurrentOrganization({ ...baseOrg });
		render(Page);
		await screen.findByText('Gave up');

		for (const [i, words] of [['Details'], ['Details', 'Retry']].entries()) {
			const [trigger] = [screen.getAllByRole('button', { name: 'Actions for Ops Slack', hidden: true })[i]];
			await fireEvent.keyDown(trigger, { key: 'Enter' });
			await waitFor(() => expect(screen.getAllByRole('menuitem').map((m) => m.textContent?.trim())).toEqual(words));
			await fireEvent.keyDown(screen.getAllByRole('menuitem')[0], { key: 'Escape' });
			await waitFor(() => expect(screen.queryByRole('menuitem')).toBeNull());
		}
	});

	it('hides Retry from members', async () => {
		deliveriesApi.listWebhookDeliveries.mockResolvedValue([delivery('d2', 'dead')]);
		organizationStore.setCurrentOrganization({ ...baseOrg, role: 'member' });
		render(Page);
		await screen.findByText('Gave up');

		expect(await openRowMenu('Ops Slack')).toEqual(['Details']);
	});

	it('shows the host only and the resolved destination name', async () => {
		deliveriesApi.listWebhookDeliveries.mockResolvedValue([delivery('d1', 'delivered')]);
		organizationStore.setCurrentOrganization({ ...baseOrg });
		const { container } = render(Page);
		await screen.findByText('hooks.slack.com');
		await screen.findByText('Ops Slack');

		expect(container.textContent).not.toContain('T0001');
		expect(container.textContent).not.toContain('secretpart');
	});

	it('labels statuses Delivered, Retrying, Gave up and Pending', async () => {
		deliveriesApi.listWebhookDeliveries.mockResolvedValue([
			delivery('d1', 'delivered'),
			delivery('d2', 'failed'),
			delivery('d3', 'dead'),
			delivery('d4', 'pending'),
		]);
		organizationStore.setCurrentOrganization({ ...baseOrg });
		const { container } = render(Page);
		await screen.findByText('Gave up');

		const cells = Array.from(container.querySelectorAll('tbody span.rounded-full')).map((e) =>
			e.textContent?.trim()
		);
		expect(cells).toEqual(['Delivered', 'Retrying', 'Gave up', 'Pending']);
	});

	it('asks for offset 50 on the next page', async () => {
		const full = Array.from({ length: 51 }, (_, i) => delivery(`d${i}`, 'delivered'));
		deliveriesApi.listWebhookDeliveries.mockResolvedValue(full);
		organizationStore.setCurrentOrganization({ ...baseOrg });
		render(Page);
		const next = await screen.findByRole('button', { name: 'Next' });

		deliveriesApi.listWebhookDeliveries.mockClear();
		deliveriesApi.listWebhookDeliveries.mockResolvedValue([]);
		await fireEvent.click(next);

		await waitFor(() =>
			expect(deliveriesApi.listWebhookDeliveries).toHaveBeenCalledWith(
				expect.objectContaining({ offset: 50, limit: 51 })
			)
		);
	});

	it('reads the filters and the page from the URL, and writes them back', async () => {
		(page as { url: URL }).url = new URL('http://localhost/log?status=dead&destination=c1&page=2');
		deliveriesApi.listWebhookDeliveries.mockResolvedValue(
			Array.from({ length: 51 }, (_, i) => delivery(`d${i}`, 'dead'))
		);
		organizationStore.setCurrentOrganization({ ...baseOrg });
		render(Page);
		const next = await screen.findByRole('button', { name: 'Next' });
		expect(deliveriesApi.listWebhookDeliveries).toHaveBeenCalledWith(
			expect.objectContaining({ status: 'dead', channelId: 'c1', offset: 50 })
		);

		await fireEvent.click(next);

		expect(goto).toHaveBeenCalledWith('/log?status=dead&destination=c1&page=3', expect.anything());
	});

	it('sends a delivered message again only after confirmation', async () => {
		deliveriesApi.listWebhookDeliveries.mockResolvedValue([delivery('d1', 'delivered')]);
		deliveriesApi.replayWebhookDelivery.mockResolvedValue({});
		organizationStore.setCurrentOrganization({ ...baseOrg });
		render(Page);

		await screen.findByRole('button', { name: 'Actions for Ops Slack' });
		await chooseRowAction('Ops Slack', 'Send again');
		const dialog = await screen.findByRole('alertdialog');
		expect(deliveriesApi.replayWebhookDelivery).not.toHaveBeenCalled();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Send again' }));

		await waitFor(() => expect(deliveriesApi.replayWebhookDelivery).toHaveBeenCalledWith('d1'));
	});

	it('asks before retrying a dead letter too', async () => {
		deliveriesApi.listWebhookDeliveries.mockResolvedValue([delivery('d1', 'dead')]);
		deliveriesApi.replayWebhookDelivery.mockResolvedValue({});
		organizationStore.setCurrentOrganization({ ...baseOrg });
		render(Page);

		await screen.findByRole('button', { name: 'Actions for Ops Slack' });
		await chooseRowAction('Ops Slack', 'Retry');
		const dialog = await screen.findByRole('alertdialog');
		expect(deliveriesApi.replayWebhookDelivery).not.toHaveBeenCalled();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Send again' }));

		await waitFor(() => expect(deliveriesApi.replayWebhookDelivery).toHaveBeenCalledWith('d1'));
	});

	it('shows the attempts of a delivery, and says what the log leaves out', async () => {
		deliveriesApi.listWebhookDeliveries.mockResolvedValue([delivery('d1', 'dead')]);
		deliveriesApi.getWebhookDelivery.mockResolvedValue({
			delivery: delivery('d1', 'dead', { lastError: 'HTTP 404: no_service' }),
			attempts: [
				{ id: 'a1', deliveryId: 'd1', attemptNumber: 1, statusCode: 404, durationMs: 12, responseExcerpt: 'no_service', error: 'HTTP 404', createdAt: '2026-08-10T10:00:00.000Z' },
			],
		});
		organizationStore.setCurrentOrganization({ ...baseOrg });
		render(Page);
		expect(screen.getByText(/Email, in-app notifications and destination tests are not recorded/)).toBeInTheDocument();

		await screen.findByRole('button', { name: 'Actions for Ops Slack' });
		await chooseRowAction('Ops Slack', 'Details');

		const dialog = await screen.findByRole('dialog');
		await within(dialog).findByText('Attempt 1: HTTP 404');
		expect(within(dialog).getByText(/The address or chat was not found/)).toBeInTheDocument();
		expect(dialog.textContent).not.toContain('secretpart');
	});

	it('shows the empty state', async () => {
		organizationStore.setCurrentOrganization({ ...baseOrg });
		render(Page);
		expect(await screen.findByText('No deliveries yet')).toBeInTheDocument();
	});

	it('shows the error state and reloads on Retry', async () => {
		deliveriesApi.listWebhookDeliveries.mockRejectedValueOnce(new Error('boom'));
		organizationStore.setCurrentOrganization({ ...baseOrg });
		render(Page);
		await screen.findByText('Could not load the delivery log');

		deliveriesApi.listWebhookDeliveries.mockResolvedValue([delivery('d1', 'delivered')]);
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

		await screen.findByText('hooks.slack.com');
		expect(deliveriesApi.listWebhookDeliveries).toHaveBeenCalledTimes(2);
	});
});

describe('delivery log refresh control', () => {
	beforeEach(() => {
		localStorage.clear();
		deliveriesApi.listWebhookDeliveries.mockReset();
		deliveriesApi.listWebhookDeliveries.mockResolvedValue([]);
		channelsApi.list.mockReset();
		channelsApi.list.mockResolvedValue([]);
		notificationChannelsStore.reset();
		authStore.setAuth({ id: 'user-1', email: 'a@b.c', name: 'Test User' }, 'token-1');
		organizationStore.clear();
		organizationStore.setCurrentOrganization({ ...baseOrg });
	});

	it('the header button reloads the log and auto-refresh is off by default', async () => {
		render(Page);
		await waitFor(() => expect(deliveriesApi.listWebhookDeliveries).toHaveBeenCalledTimes(1));
		expect(screen.queryByTestId('refresh-interval')).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
		await waitFor(() => expect(deliveriesApi.listWebhookDeliveries).toHaveBeenCalledTimes(2));
	});
});

describe('delivery log on a phone', () => {
	it('shows event, attempts and every action on a card, without a table', async () => {
		const real = window.matchMedia;
		window.matchMedia = ((query: string) => ({
			matches: query.includes('max-width'),
			media: query,
			addEventListener: () => {},
			removeEventListener: () => {},
		})) as unknown as typeof window.matchMedia;
		try {
			deliveriesApi.listWebhookDeliveries.mockResolvedValue([delivery('d2', 'dead')]);
			organizationStore.setCurrentOrganization({ ...baseOrg });
			render(Page);
			await screen.findByText('Gave up');
			expect(screen.queryByRole('table')).toBeNull();
			expect(screen.getByText('monitor.status_changed')).toBeTruthy();
			expect(screen.getByText('2/5 attempts')).toBeTruthy();
			expect(await openRowMenu('hooks.slack.com')).toEqual(['Details', 'Retry']);
		} finally {
			window.matchMedia = real;
		}
	});
});
