import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import type { IncidentListItem } from '@logtide/shared';

const h = vi.hoisted(() => ({ update: vi.fn() }));
vi.mock('$lib/api/incidents', () => ({ incidentsAPI: { update: h.update } }));
vi.mock('$lib/stores/toast', () => ({ toastStore: { error: vi.fn(), success: vi.fn() } }));

import CaseFieldsPanel from './CaseFieldsPanel.svelte';
import { buildPublishToStatusPageUrl, parseInboxUrl, serializeInboxUrl, toInboxFilters } from './incident-model';
import { matchesInbox } from './inbox-controller';
import { exportIncidentToPdf } from '$lib/utils/siem';

const incident = (extra: Partial<IncidentListItem> = {}) =>
	({
		id: 'i1',
		organizationId: 'o1',
		title: 'CANARY title',
		description: 'CANARY description',
		severity: 'critical',
		status: 'open',
		source: 'monitor',
		projectId: null,
		monitorId: 'm1',
		createdAt: '2026-03-10T12:00:00.000Z',
		...extra,
	}) as IncidentListItem;

afterEach(() => vi.restoreAllMocks());

describe('TLP:RED in the browser', () => {
	it('fills nothing of the incident into a status page draft', () => {
		expect(buildPublishToStatusPageUrl(incident())).toContain('CANARY');
		expect(buildPublishToStatusPageUrl(incident({ tlp: 'RED' }))).not.toContain('CANARY');
	});

	it('exports a report with the link only', async () => {
		let written = '';
		vi.spyOn(window, 'open').mockReturnValue({
			document: { write: (html: string) => (written = html), close: () => {} },
		} as never);
		await exportIncidentToPdf({
			incident: incident({ tlp: 'RED', affectedServices: ['CANARY-api'], caseReference: 'CANARY-1' }),
			detections: [{ ruleTitle: 'CANARY rule' } as never],
			comments: [{ comment: 'CANARY comment' } as never],
			history: [],
		});
		expect(written).toContain('/dashboard/incidents/i1');
		expect(written).not.toContain('CANARY');
		expect(written).not.toMatch(/critical/i);
	});
});

describe('case fields in the list URL', () => {
	const url = (query: string) => new URL(`http://x/dashboard/incidents${query}`);

	it('round trips filters, search, dates and sorting', () => {
		const state = parseInboxUrl(
			url('?priority=P1,P2&tlp=RED,none&q=disk&from=2026-03-01&to=2026-03-31&sort=priority&order=asc'),
			null
		);
		expect(state).toMatchObject({ priority: ['P1', 'P2'], tlp: ['RED', 'none'], q: 'disk', sort: 'priority', order: 'asc' });
		expect(parseInboxUrl(serializeInboxUrl(state, url('')), null)).toEqual(state);
		const filters = toInboxFilters(state, 'o1', 25);
		expect(new Date(filters.to!).getTime() - new Date(filters.from!).getTime()).toBeGreaterThan(30 * 86_400_000);
	});

	it('ignores values it does not know', () => {
		const state = parseInboxUrl(url('?priority=P9&tlp=PINK&sort=nope&from=yesterday'), null);
		expect(state).not.toHaveProperty('priority');
		expect(state).not.toHaveProperty('tlp');
		expect(state).not.toHaveProperty('sort');
		expect(state).not.toHaveProperty('from');
	});

	it('applies them to incidents arriving live', () => {
		const state = parseInboxUrl(url('?priority=P1&tlp=none&q=canary'), null);
		expect(matchesInbox(incident(), state, null)).toBe(true);
		expect(matchesInbox(incident({ priority: 'P3' }), state, null)).toBe(false);
		expect(matchesInbox(incident({ tlp: 'RED' }), state, null)).toBe(false);
		expect(matchesInbox(incident(), parseInboxUrl(url('?sort=title'), null), null)).toBe(false);
	});
});

describe('CaseFieldsPanel', () => {
	it('shows the label, warns on RED and saves the reference', async () => {
		const onUpdated = vi.fn();
		h.update.mockResolvedValue(incident({ caseReference: 'JIRA-7' }));
		render(CaseFieldsPanel, { props: { incident: incident({ tlp: 'RED' }), organizationId: 'o1', onUpdated } });
		expect(screen.getAllByText('TLP:RED').length).toBeGreaterThan(0);
		expect(screen.getByText(/only say that this incident changed/)).toBeTruthy();

		await fireEvent.input(screen.getByLabelText('Case reference'), { target: { value: ' JIRA-7 ' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		expect(h.update).toHaveBeenCalledWith('i1', 'o1', { caseReference: 'JIRA-7' });
		await vi.waitFor(() => expect(onUpdated).toHaveBeenCalled());
	});
});
