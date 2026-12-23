import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ entity: vi.fn(), settings: vi.fn(), reset: vi.fn(), createGroup: vi.fn() }));
vi.mock('$lib/api/risk', () => ({ riskAPI: h }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: vi.fn().mockResolvedValue({ projects: [] }) } }));

import Page from './+page.svelte';
import { organizationStore } from '$lib/stores/organization';
import { page } from '$app/state';

const contribution = (id: string, points: number, repeat: number) => ({
  detectionId: id,
  ruleId: 'r',
  sourceKind: 'sigma',
  ruleTitle: 'SSH: wrong password',
  service: 'sshd',
  severity: 'medium',
  at: '2026-12-22T01:00:00Z',
  repeat,
  points,
  incidentId: null,
});

const detail = {
  projectId: null,
  type: 'ip',
  value: '203.0.113.7',
  score: 30,
  previousScore: 30,
  threshold: 100,
  excluded: false,
  multiplier: 1.25,
  tactics: ['initial_access', 'persistence'],
  countingFrom: '2026-12-01T00:00:00Z',
  contributions: [contribution('a', 18, 1), contribution('b', 9, 2)],
  otherContributions: 3,
  otherPoints: 3,
  history: [
    { at: '2026-12-15T00:00:00Z', score: 0 },
    { at: '2026-12-22T00:00:00Z', score: 30 },
  ],
  resets: [],
  incidents: [],
};

beforeEach(() => {
  localStorage.clear();
  Object.values(h).forEach((m) => m.mockReset());
  h.entity.mockResolvedValue(detail);
  h.settings.mockResolvedValue({ canChangeEntities: true });
  h.reset.mockResolvedValue({});
  (page as { url: URL }).url = new URL('http://localhost/dashboard/security/entities/detail?type=ip&value=203.0.113.7');
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ id: 'org-1', name: 'Acme', slug: 'acme', role: 'admin' } as never);
});

describe('entity page', () => {
  it('sums it up, and has one row per rule that adds up to the score', async () => {
    render(Page);
    expect(await screen.findByText(/^30 points, 70 below the 100 that open an incident/)).toBeInTheDocument();
    const list = screen.getByRole('region', { name: 'Why this score' });
    expect(within(list).getByText('Total').parentElement).toHaveTextContent('30');
    expect(list).toHaveTextContent('3 smaller detections, not in the rows above');
    expect(list).toHaveTextContent('Multiplied by 1.25');
    expect(within(list).getAllByRole('button', { expanded: false })).toHaveLength(1);
  });

  it('unfolds a rule: ten detections, then more, and the way to the rule', async () => {
    const many = Array.from({ length: 12 }, (_, i) => contribution(`d${i}`, 2, i + 1));
    h.entity.mockResolvedValue({ ...detail, score: 24, contributions: many, otherContributions: 0, otherPoints: 0 });
    render(Page);
    await fireEvent.click(await screen.findByRole('button', { name: 'SSH: wrong password' }));
    const list = screen.getByRole('list', { name: 'Detections of SSH: wrong password' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(10);
    expect(within(list).getAllByRole('link')[0]).toHaveAttribute('href', '/dashboard/security/detections/d0');
    expect(screen.getByRole('link', { name: 'Open the rule' })).toHaveAttribute('href', '/dashboard/security/rules/r');
    await fireEvent.click(screen.getByRole('button', { name: /Show more/ }));
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(12));
    await waitFor(() => expect(within(list).getAllByRole('link')[10]).toHaveFocus());
    expect(screen.queryByRole('button', { name: /Show more/ })).toBeNull();
  });

  it('shows three incidents, and all of them in a panel with the closed ones apart', async () => {
    const incidents = Array.from({ length: 6 }, (_, i) => ({ id: `i${i}`, title: `Incident ${i}`, status: i === 1 ? 'resolved' : 'open' }));
    h.entity.mockResolvedValue({ ...detail, incidents });
    render(Page);
    const part = await screen.findByRole('region', { name: 'Incidents' });
    expect(within(part).getAllByRole('listitem').map((li) => li.querySelector('a')!.textContent)).toEqual(['Incident 0', 'Incident 2', 'Incident 3']);
    expect(screen.getByRole('link', { name: 'Open the newest incident' })).toHaveAttribute('href', '/dashboard/incidents/i0');
    await fireEvent.click(within(part).getByRole('button', { name: 'All 6 incidents' }));
    const panel = await screen.findByRole('dialog');
    expect(within(within(panel).getByRole('list', { name: 'Open incidents' })).getAllByRole('listitem')).toHaveLength(5);
    expect(within(panel).getByRole('list', { name: 'Closed incidents' })).toHaveTextContent('Incident 1');
  });

  it('leaves a single open incident to the button of the header', async () => {
    h.entity.mockResolvedValue({ ...detail, incidents: [{ id: 'i1', title: 'One', status: 'open' }] });
    render(Page);
    expect(await screen.findByRole('link', { name: 'Open its incident' })).toHaveAttribute('href', '/dashboard/incidents/i1');
    expect(screen.queryByRole('region', { name: 'Incidents' })).toBeNull();
  });

  it('can be read without the chart and with the keyboard', async () => {
    render(Page);
    const chart = await screen.findByRole('img', { name: /from 0 to 30/ });
    const table = screen.getByRole('table', { name: 'Score over the last 7 days' });
    expect(table).toHaveTextContent('30');
    expect(table.closest('.sr-only')).not.toBeNull();
    expect(screen.queryByText('The chart as a table')).toBeNull();
    await fireEvent.keyDown(chart, { key: 'Home' });
    expect(chart.parentElement!.querySelector('[aria-live]')).toHaveTextContent('0');
  });

  it('resets only with a reason', async () => {
    render(Page);
    await fireEvent.keyDown(await screen.findByRole('button', { name: 'More actions' }), { key: 'Enter' });
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Reset score' }));
    const dialog = await screen.findByRole('alertdialog');
    const confirm = within(dialog).getByRole('button', { name: 'Reset score' });
    expect(confirm).toBeDisabled();
    await fireEvent.input(within(dialog).getByRole('textbox'), { target: { value: 'scanner of ours' } });
    await fireEvent.click(confirm);
    await waitFor(() =>
      expect(h.reset).toHaveBeenCalledWith(
        { organizationId: 'org-1', projectId: null, type: 'ip', value: '203.0.113.7' },
        'scanner of ours',
      ),
    );
  });

  it('says when the score may not be seen', async () => {
    h.entity.mockRejectedValue(Object.assign(new Error('Only organization owners and admins can do this'), { status: 403 }));
    render(Page);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('You cannot see this score'));
  });
});
