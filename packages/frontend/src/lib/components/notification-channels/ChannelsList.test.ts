import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
	state: { channels: [] as unknown[], loading: false, error: null as string | null, encryptionAvailable: true },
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
	notificationChannelsAPI: { getUsage: vi.fn().mockResolvedValue({}) },
}));

import ChannelsList from './ChannelsList.svelte';
import { organizationStore } from '$lib/stores/organization';

const realMatchMedia = window.matchMedia;

beforeEach(() => {
	h.state.channels = [
		{ id: 'c1', name: 'Ops hook', type: 'webhook', enabled: true, config: { url: 'https://hooks.example.com/x' } },
	];
	h.state.error = null;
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

	it('never shows a failed load as an empty list', () => {
		h.state.channels = [];
		h.state.error = 'Failed to fetch';
		render(ChannelsList);
		expect(screen.getByRole('alert')).toHaveTextContent('Could not reach the server');
		expect(screen.queryByText('No destinations yet')).not.toBeInTheDocument();
	});
});
