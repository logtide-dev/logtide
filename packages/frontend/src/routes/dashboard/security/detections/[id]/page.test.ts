import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ goto: vi.fn(), list: vi.fn(), groups: vi.fn(), context: vi.fn(), createIncident: vi.fn() }));

vi.mock('$app/navigation', () => ({ goto: h.goto }));
vi.mock('$app/state', () => import('$lib/components/shell/__stubs__/reactive-page.svelte'));
vi.mock('$lib/api/detections', async (original) => ({
  ...(await original<typeof import('$lib/api/detections')>()),
  detectionsAPI: { list: h.list, groups: h.groups, createIncident: h.createIncident },
}));
vi.mock('$lib/api/projects', () => ({
  projectsAPI: { getProjects: vi.fn().mockResolvedValue({ projects: [{ id: 'p1', name: 'Web' }] }) },
}));
vi.mock('$lib/api/logs', () => ({ logsAPI: { getLogContext: h.context } }));
vi.mock('$lib/api/sigma', () => ({ sigmaAPI: {} }));
vi.mock('$lib/api/siem', () => ({ getIncident: vi.fn().mockResolvedValue({ incident: { title: 'Break-in' } }) }));

import Page from './+page.svelte';
import { page } from '$app/state';
import { organizationStore } from '$lib/stores/organization';
import { DetectionApiError } from '$lib/api/detections';
import { rememberTrail } from '$lib/components/siem/detections/detection-trail';
import type { DetectionGroup } from '@logtide/shared';

const event = (extra: Record<string, unknown> = {}) => ({
  id: 'd1', time: '2026-12-22T10:05:00.000Z', organizationId: 'org-1', projectId: 'p1', sigmaRuleId: 'r1', ruleId: 'r1', sourceKind: 'sigma',
  logId: 'l1', severity: 'high', ruleTitle: 'Failed logins', ruleDescription: 'Many wrong passwords', mitreTactics: null,
  mitreTechniques: null, service: 'api', logLevel: 'error', logMessage: 'bad password from 81.2.69.160', traceId: null,
  matchedFields: { src_ip: '81.2.69.160' }, incidentId: null, category: 'security',
  entities: [{ type: 'ip', value: '81.2.69.160', isPublicIp: true }], primaryEntity: { type: 'ip', value: '81.2.69.160' },
  ...extra,
});
const row = (extra: Record<string, unknown> = {}) =>
  ({
    ruleId: 'r1', sourceKind: 'sigma', sigmaRuleId: 'r1', ruleTitle: 'Failed logins', projectId: 'p1', service: 'api', severity: 'high',
    category: 'security', entity: { type: 'ip', value: '81.2.69.160' }, incidentId: null, count: 4,
    from: '2026-12-22T10:00:00.000Z', to: '2026-12-22T10:05:00.000Z', latestDetectionId: 'd1', ...extra,
  }) as DetectionGroup;
const log = (id: string, time: string) => ({ id, time, projectId: 'p1', service: 'api', level: 'info', message: `log ${id}` });

const open = (id: string) => ((page as unknown as { params: Record<string, string> }).params = { id });
const role = (r: 'owner' | 'member', id = 'org-1') =>
  organizationStore.setCurrentOrganization({
    id, name: 'Acme', slug: 'acme', ownerId: 'u', role: r, retentionDays: 90, createdAt: new Date(), updatedAt: new Date(),
  });

beforeEach(() => {
  Object.values(h).forEach((m) => m.mockReset());
  h.list.mockResolvedValue({ detections: [event()], total: 1 });
  h.groups.mockResolvedValue({ groups: [row(), row({ service: 'web', latestDetectionId: 'd5' })], total: 2 });
  h.context.mockResolvedValue({
    before: [log('l0', '2026-12-22T10:04:59.000Z')],
    current: log('l1', '2026-12-22T10:05:00.000Z'),
    after: [log('l2', '2026-12-22T10:05:01.000Z')],
    applied: { service: 'api', hostname: null },
  });
  sessionStorage.clear();
  localStorage.clear();
  organizationStore.clear();
  role('owner');
  open('d1');
});
afterEach(() => sessionStorage.clear());

const heading = () => screen.findByRole('heading', { level: 1, name: 'Failed logins' });

describe('detection page', () => {
  it('opens from its address alone, with the logs, what is around them, the facts and what is similar', async () => {
    render(Page);
    await heading();
    expect(screen.getByText('This rule matched once on api, involving the address 81.2.69.160.')).toBeInTheDocument();
    expect(h.list.mock.calls[0][0]).toMatchObject({ organizationId: 'org-1', like: 'd1', test: false });
    await waitFor(() => expect(screen.getByRole('region', { name: 'Logs' }).querySelector('mark')?.textContent).toBe('81.2.69.160'));
    const around = await screen.findByRole('list', { name: 'Logs around it, oldest first' });
    expect(within(around).getAllByRole('listitem').map((li) => li.textContent?.match(/log l\d/)?.[0])).toEqual(['log l0', 'log l1', 'log l2']);
    expect(h.context).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', logId: 'l1', sameService: true }));
    expect(within(screen.getByRole('region', { name: 'Rule' })).getByRole('link', { name: 'Failed logins' })).toHaveAttribute('href', '/dashboard/security/rules/r1');
    const similar = await screen.findByRole('list', { name: 'Similar detections' });
    expect(within(similar).getByRole('link')).toHaveAttribute('href', '/dashboard/security/detections/d5');
    // Opened from nowhere: nothing before or after it.
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
  });

  it('finds what a rule in test made, and offers no incident for it', async () => {
    h.list.mockImplementation(async (q: { test: boolean }) => (q.test ? { detections: [event()], total: 1 } : { detections: [], total: 0 }));
    render(Page);
    await heading();
    expect(screen.getByText('Test')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create incident' })).toBeNull();
  });

  it('says not found for an unknown or foreign one and for an address that is none', async () => {
    h.list.mockResolvedValue({ detections: [], total: 0 });
    const first = render(Page);
    expect(await screen.findByText('It may be older than what is kept, or it belongs to another organization.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to detections' })).toHaveAttribute('href', '/dashboard/security/detections');
    first.unmount();
    h.list.mockRejectedValue(new DetectionApiError('bad id', 400));
    render(Page);
    expect(await screen.findByRole('link', { name: 'Back to detections' })).toBeInTheDocument();
  });

  it('can be tried again after a failure', async () => {
    h.list.mockRejectedValueOnce(new Error('boom'));
    render(Page);
    await fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await heading();
  });

  it('goes on through the list it was opened from, and back to it', async () => {
    rememberTrail({
      organizationId: 'org-1', test: false, back: '/dashboard/security/detections?severity=high',
      rows: [row(), row({ ruleTitle: 'Second', latestDetectionId: 'd2', incidentId: 'i7' })],
    });
    render(Page);
    await heading();
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Detections' })).toHaveAttribute('href', '/dashboard/security/detections?severity=high');
    await fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(h.goto).toHaveBeenCalledWith('/dashboard/security/detections/d2', expect.objectContaining({ replaceState: true }));
    open('d2');
    expect(await screen.findByRole('heading', { level: 1, name: 'Second' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open incident' })).toHaveAttribute('href', '/dashboard/incidents/i7');
  });

  it('never follows the list of another organization', async () => {
    rememberTrail({ organizationId: 'org-2', test: false, back: '/x', rows: [row({ ruleTitle: 'Theirs' })] });
    render(Page);
    await heading();
    expect(screen.queryByText('1 of 1')).toBeNull();
    expect(screen.queryByText('Theirs')).toBeNull();
  });

  it('offers a member no exception', async () => {
    role('member');
    render(Page);
    await heading();
    await screen.findByRole('list', { name: 'Logs around it, oldest first' });
    await fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: 'Logs around it' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /exception/ })).toBeNull();
  });
});
