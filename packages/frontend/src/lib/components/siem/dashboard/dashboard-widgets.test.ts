import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/svelte';
import { goto } from '$app/navigation';
import { displayPreferences } from '$lib/stores/display-preferences';
import { severityTone } from '$lib/utils/severity';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import SeverityBadge from '../shared/SeverityBadge.svelte';
import TopThreatsCompact from './TopThreatsCompact.svelte';
import RecentEventsTable from './RecentEventsTable.svelte';
import StatsBar from './StatsBar.svelte';
import SeverityChart from './SeverityChart.svelte';
import AffectedServicesCompact from './AffectedServicesCompact.svelte';

beforeEach(() => {
	class RO {
		observe() {}
		disconnect() {}
		unobserve() {}
	}
	vi.stubGlobal('ResizeObserver', RO);
	displayPreferences.set({ hour12: false, timeZone: 'UTC' });
	vi.clearAllMocks();
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe('SeverityBadge', () => {
	it('critical badge classes equal severityTone critical badge', () => {
		const { container } = render(SeverityBadge, { props: { severity: 'critical' } });
		const el = container.querySelector('span')!;
		for (const cls of severityTone('critical').badge.split(' ')) {
			expect(el.classList.contains(cls)).toBe(true);
		}
		expect(container.innerHTML).not.toMatch(/bg-(purple|red|orange|yellow)-/);
	});
});

describe('TopThreatsCompact', () => {
	it('bar uses the severityTone dot class and calls onThreatClick with the threat', async () => {
		const threat = {
			ruleId: 'r1',
			ruleTitle: 'Brute force',
			count: 1200,
			severity: 'high' as const,
			mitreTactics: null,
			mitreTechniques: null,
		};
		const onThreatClick = vi.fn();
		const { container, getByText } = render(TopThreatsCompact, {
			props: { threats: [threat], onThreatClick },
		});
		const bar = container.querySelector('[data-testid="threat-bar"]')!;
		expect(bar.classList.contains(severityTone('high').dot)).toBe(true);
		expect(getByText('1,200')).toBeTruthy();

		await fireEvent.click(getByText('Brute force'));
		expect(onThreatClick).toHaveBeenCalledWith(threat);
	});
});

describe('RecentEventsTable', () => {
	it('renders time through Timestamp with the zone in its title', () => {
		const event = {
			id: 'e1',
			time: '2026-03-05T21:07:09.047Z',
			ruleTitle: 'Rule one',
			service: 'api',
			severity: 'medium',
		} as never;
		const { container } = render(RecentEventsTable, { props: { events: [event] } });
		const time = container.querySelector('time')!;
		expect(time.getAttribute('datetime')).toBe('2026-03-05T21:07:09.047Z');
		expect(time.textContent).toBe('Mar 5, 21:07:09');
		expect(time.getAttribute('title')).toContain('UTC');
	});
});

describe('RecentEventsTable view all', () => {
	it('opens the security detections', async () => {
		const event = { id: 'e1', time: '2026-03-05T21:07:09.047Z', ruleTitle: 'R', service: 'api', severity: 'low' } as never;
		const { getByRole } = render(RecentEventsTable, { props: { events: [event] } });
		await fireEvent.click(getByRole('button', { name: /View all/ }));
		expect(goto).toHaveBeenCalledWith('/dashboard/security/detections?category=security');
	});
});

describe('StatsBar', () => {
	it('severity dots use the severity module classes', () => {
		const { container } = render(StatsBar, {
			props: {
				stats: {
					severityDistribution: [{ severity: 'critical', count: 3 }],
					totalDetections: 1500,
					totalIncidents: 2,
					openIncidents: 1,
				} as never,
			},
		});
		const dots = [...container.querySelectorAll('[data-testid="severity-dot"]')];
		expect(dots).toHaveLength(4);
		expect(dots[0].classList.contains(severityTone('critical').dot)).toBe(true);
		expect(dots[1].classList.contains(severityTone('high').dot)).toBe(true);
		expect(container.innerHTML).not.toMatch(/bg-(purple|red|orange|blue)-500/);
	});
});

describe('affected services', () => {
	const service = { serviceName: 'api', detectionCount: 4200, criticalCount: 2, highCount: 1 } as never;

	it('compact bar comes from severityTone', () => {
		const compact = render(AffectedServicesCompact, { props: { services: [service] } });
		expect(compact.container.innerHTML).toContain(severityTone('critical').dot);
	});
});

describe('SeverityChart', () => {
	it('lists every severity with its count and share as text', () => {
		const { getAllByRole } = render(SeverityChart, {
			props: {
				distribution: [
					{ severity: 'critical', count: 1000 },
					{ severity: 'low', count: 5 },
				] as never,
			},
		});
		const rows = getAllByRole('listitem').map((li) => li.textContent?.replace(/\s+/g, ' ').trim());
		expect(rows[0]).toBe('Critical 1,000 100%');
		expect(rows[1]).toBe('High 0 0%');
		expect(rows[3]).toBe('Low 5 0%');
	});
});
