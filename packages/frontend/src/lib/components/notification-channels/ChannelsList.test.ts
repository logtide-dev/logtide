import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
	state: { channels: [] as unknown[], loading: false, error: null as string | null, encryptionAvailable: true },
	getUsage: vi.fn(),
}));

vi.mock('$lib/stores/notification-channels', () => ({
	notificationChannelsStore: {
		load: vi.fn(),
		subscribe: (run: (value: typeof h.state) => void) => {
			run(h.state);
			return () => {};
		},
	},
}));
vi.mock('$lib/api/notification-channels', () => ({
	notificationChannelsAPI: { getUsage: h.getUsage },
}));

import ChannelsList from './ChannelsList.svelte';
import { organizationStore } from '$lib/stores/organization';

const realMatchMedia = window.matchMedia;

beforeEach(() => {
	h.state.channels = [
		{ id: 'c1', name: 'Ops hook', type: 'webhook', enabled: true, config: { url: 'https://hooks.example.com/x' } },
	];
	h.state.error = null;
	h.getUsage.mockReset().mockResolvedValue({});
	organizationStore.setCurrentOrganization({ id: 'org-1', role: 'owner' } as never);
});

afterEach(() => {
	window.matchMedia = realMatchMedia;
});

describe('ChannelsList', () => {
	it('shows target, switch and actions of each destination on a phone', () => {
		window.matchMedia = ((query: string) => ({
			matches: query.includes('max-width'),
			media: query,
			addEventListener: () => {},
			removeEventListener: () => {},
		})) as unknown as typeof window.matchMedia;
		render(ChannelsList);
		expect(screen.queryByRole('table')).not.toBeInTheDocument();
		expect(screen.getByText('hooks.example.com')).toBeInTheDocument();
		expect(screen.getByRole('switch', { name: 'Enable Ops hook' })).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Actions for Ops hook' })).toBeInTheDocument();
	});

	it('shows when an email destination last sent and why it then failed', async () => {
		h.state.channels = [
			{ id: 'e1', name: 'Mail', type: 'email', enabled: true, config: { recipients: ['ops@example.com'] } },
		];
		h.getUsage.mockResolvedValue({
			e1: {
				rules: [],
				defaults: [],
				openIncidents: 0,
				lastDeliveredAt: '2026-12-20T10:00:00.000Z',
				lastError: { message: 'Invalid login: 535 5.7.8 rejected', at: '2026-12-21T10:00:00.000Z' },
			},
		});
		render(ChannelsList);
		expect((await screen.findAllByText(/The mail server rejected the login/)).length).toBeGreaterThan(0);
		expect(screen.queryByText('Not recorded for email')).not.toBeInTheDocument();
		expect(screen.queryByRole('link', { name: 'Deliveries of Mail' })).not.toBeInTheDocument();
	});

	it('counts detectors and open incidents as use of a destination', async () => {
		h.getUsage.mockResolvedValue({
			c1: {
				rules: [{ kind: 'detector', id: 'd1', name: 'Travel', otherDestinations: 0, noFallback: true }],
				defaults: [],
				openIncidents: 2,
				lastDeliveredAt: null,
				lastError: null,
			},
		});
		render(ChannelsList);
		expect((await screen.findAllByText('1 rule, 2 open incidents')).length).toBeGreaterThan(0);
		await fireEvent.click(screen.getByRole('button', { name: '1 rule, 2 open incidents' }));
		expect(await screen.findByText('Anomaly detector: Travel')).toBeInTheDocument();
	});

	it('never shows a failed load as an empty list', () => {
		h.state.channels = [];
		h.state.error = 'Failed to fetch';
		render(ChannelsList);
		expect(screen.getByRole('alert')).toHaveTextContent('Could not reach the server');
		expect(screen.queryByText('No destinations yet')).not.toBeInTheDocument();
	});
});
