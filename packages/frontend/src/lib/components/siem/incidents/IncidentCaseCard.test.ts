import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

vi.mock('$lib/api/incidents', () => ({ incidentsAPI: { update: vi.fn() } }));
import IncidentCaseCard from './IncidentCaseCard.svelte';

const members = [{ id: 'm1', user: { id: 'u1', name: 'Ada Lovelace', email: 'ada@example.com' } }] as never;
const props = (over: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => ({
  incident: {
    id: 'i1', status: 'open', source: 'sigma', severity: 'high', projectId: 'p1', project: { id: 'p1', name: 'Web' }, assigneeId: 'u1',
    traceId: null, createdAt: '2026-10-22T10:00:00.000Z', lastEventAt: '2026-10-22T10:20:00.000Z', resolvedAt: null, ...over,
  } as never,
  organizationId: 'org-1', members, busy: false, onStatus: vi.fn(), onAssign: vi.fn(), onUpdated: vi.fn(), ...more,
});

async function options() {
  const field = screen.getByRole('combobox', { name: 'Status' });
  await fireEvent.keyDown(field, { key: 'Enter' });
  return screen.findAllByRole('option');
}

describe('IncidentCaseCard', () => {
  it('offers the moves the page has, and puts the field back when one is refused', async () => {
    const onStatus = vi.fn().mockResolvedValue(false);
    render(IncidentCaseCard, { props: props({}, { onStatus }) });
    const list = await options();
    expect(list.map((o) => o.textContent?.trim())).toEqual(['Open', 'Acknowledged', 'Resolved', 'False positive']);
    list[2].focus();
    await fireEvent.keyDown(list[2], { key: 'Enter' });
    await fireEvent.pointerUp(list[2]);
    await waitFor(() => expect(onStatus).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Status' })).toHaveTextContent('Open'));
  });

  it('a merged one stays as it is', () => {
    render(IncidentCaseCard, { props: props({ status: 'resolved', mergedIntoIncidentId: 'i0' }) });
    expect(screen.getByRole('combobox', { name: 'Status' })).toBeDisabled();
  });

  it('shows All projects when the incident has no project', () => {
    render(IncidentCaseCard, { props: props({ project: null, projectId: null }) });
    expect(screen.getByText('All projects')).toBeTruthy();
  });

  it('unassign emits null', async () => {
    const onAssign = vi.fn();
    render(IncidentCaseCard, { props: props({}, { onAssign }) });
    await fireEvent.keyDown(screen.getByRole('button', { name: /Assignee:/ }), { key: 'Enter' });
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Unassigned' }));
    expect(onAssign).toHaveBeenCalledWith(null);
  });
});
