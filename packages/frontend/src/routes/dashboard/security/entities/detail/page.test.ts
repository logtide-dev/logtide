import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ entity: vi.fn(), settings: vi.fn(), reset: vi.fn(), createGroup: vi.fn() }));
vi.mock('$lib/api/risk', () => ({ riskAPI: h }));

import Page from './+page.svelte';
import { organizationStore } from '$lib/stores/organization';
import { page } from '$app/state';

const contribution = (id: string, points: number, repeat: number) => ({
  detectionId: id,
  ruleId: 'r',
  sourceKind: 'sigma',
  ruleTitle: `Rule ${id}`,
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
  it('lists contributions that add up to the score, with repeats in words', async () => {
    render(Page);
    const list = await screen.findByRole('region', { name: 'Contributions' });
    expect(within(list).getByText('Total').parentElement).toHaveTextContent('30');
    expect(list).toHaveTextContent('2nd from this rule in 7 days, counts 1/2');
    expect(list).toHaveTextContent('3 smaller detections not listed');
    expect(list).toHaveTextContent('multiplied by 1.25');
    expect(within(list).getByRole('link', { name: 'Rule a' })).toHaveAttribute('href', '/dashboard/security/rules/r');
    expect(screen.getByText('70 points below the line that opens an incident.')).toBeInTheDocument();
  });

  it('can be read without the chart and with the keyboard', async () => {
    render(Page);
    const chart = await screen.findByRole('img', { name: /from 0 to 30/ });
    // The one with a heading "Score" is the chart in numbers.
    expect(screen.getByRole('columnheader', { name: 'Score' }).closest('table')).toHaveTextContent('30');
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
