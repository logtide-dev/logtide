import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  getRuleDetail: vi.fn(), updateRule: vi.fn(), groups: vi.fn(), list: vi.fn(), addSample: vi.fn(), goto: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: h.goto }));
vi.mock('$app/state', () => import('$lib/components/shell/__stubs__/reactive-page.svelte'));
vi.mock('$lib/api/detections', async (original) => ({
  ...(await original<typeof import('$lib/api/detections')>()),
  detectionsAPI: { groups: h.groups, list: h.list },
}));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: async () => ({ projects: [] }) } }));
vi.mock('$lib/api/sigma-testing', () => ({
  sigmaTestingAPI: {
    listSamples: async () => ({ samples: [], max: 20 }),
    addSample: h.addSample,
    testSummary: async () => ({ summary: { ruleId: 'r1', title: 'Scanner', state: 'test', since: null, days: 7, detections: 0, services: [], entities: 0, incidents: 0, lastDetectionAt: null } }),
    listVersions: async () => ({ versions: [] }),
  },
}));
vi.mock('$lib/api/sigma', () => ({
  sigmaAPI: {
    getRuleDetail: h.getRuleDetail,
    updateRule: h.updateRule,
    listExceptions: async () => ({ exceptions: [] }),
  },
  SigmaApiError: class extends Error {},
}));
vi.mock('$lib/api/notification-channels', () => ({
  notificationChannelsAPI: { getSigmaRuleChannels: async () => [] },
}));

import DetailPage from './[id]/+page.svelte';
import { page } from '$app/state';
import { organizationStore } from '$lib/stores/organization';

const as = (role: 'owner' | 'member') =>
  organizationStore.setCurrentOrganization({
    id: 'org-1', name: 'Acme', slug: 'acme', ownerId: 'u', role,
    retentionDays: 90, createdAt: new Date(), updatedAt: new Date(),
  });
const at = (tab: string) =>
  ((page as { url: URL }).url = new URL(`http://localhost/dashboard/security/rules/r1${tab ? `?tab=${tab}` : ''}`));
/** The rule of the server, with changes. */
async function withRule(change: Record<string, unknown>) {
  const base = (await h.getRuleDetail()).rule;
  h.getRuleDetail.mockResolvedValue({ rule: { ...base, ...change } });
}
const group = {
  ruleId: 'r1', sourceKind: 'sigma', sigmaRuleId: 'r1', ruleTitle: 'Scanner', projectId: 'p1', service: 'nginx', severity: 'high',
  category: 'security', entity: { type: 'ip', value: '203.0.113.7' }, incidentId: null, count: 3,
  from: '2026-12-22T10:00:00.000Z', to: '2026-12-22T10:05:00.000Z', latestDetectionId: 'd1',
};
const event = {
  id: 'd1', time: '2026-12-22T10:05:00.000Z', organizationId: 'org-1', projectId: 'p1', ruleId: 'r1', sigmaRuleId: 'r1', sourceKind: 'sigma',
  logId: 'l1', severity: 'high', ruleTitle: 'Scanner', ruleDescription: null, mitreTactics: null, mitreTechniques: null, service: 'nginx',
  logLevel: 'info', logMessage: 'GET /.env', traceId: null, matchedFields: null, incidentId: null, category: 'security',
};

beforeEach(() => {
  localStorage.clear();
  as('member');
  (page as unknown as { params: Record<string, string> }).params = { id: 'r1' };
  at('');
  Object.values(h).forEach((m) => m.mockReset());
  h.goto.mockImplementation(async (to: string) => ((page as { url: URL }).url = new URL(to, 'http://localhost')));
  h.groups.mockResolvedValue({ groups: [], total: 0 });
  h.list.mockResolvedValue({ detections: [], total: 0 });
  h.getRuleDetail.mockResolvedValue({
    rule: {
      id: 'r1', organizationId: 'org-1', title: 'Scanner', level: 'high', enabled: false, state: 'off', editable: false,
      yaml: 'title: Scanner', hits7d: 0, lastFiredAt: null, mitreTactics: [], mitreTechniques: [],
      author: 'Florian Roth', date: null, description: null, logsource: { category: 'webserver' },
      source: 'custom', supported: false,
      supportProblems: [{ code: 'x', message: 'count() is not supported', path: 'condition' }],
      attribution: {
        author: 'Florian Roth',
        sourceUrl: 'https://github.com/SigmaHQ/sigma/blob/abc/rules/web/a.yml',
        license: { name: 'Detection Rule License 1.1', url: 'https://github.com/SigmaHQ/Detection-Rule-License' },
      },
    },
  });
});

const part = (name: string) => screen.findByRole('button', { name });

describe('rule detail', () => {
  it('keeps the author, source and licence visible', async () => {
    render(DetailPage);
    expect(await screen.findByText('Florian Roth')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Original rule on SigmaHQ' })).toHaveAttribute(
      'href',
      'https://github.com/SigmaHQ/sigma/blob/abc/rules/web/a.yml'
    );
    expect(screen.getByRole('link', { name: 'Detection Rule License 1.1' })).toBeInTheDocument();
  });

  it('gives a member every part without any button the server refuses', async () => {
    render(DetailPage);
    expect(await screen.findByText('No detections in the last 7 days')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'About this rule' })).toBeNull();
    expect(screen.getByText('Only owners and admins can change a rule.')).toBeInTheDocument();
    await fireEvent.click(await part('YAML'));
    await fireEvent.click(await part('Samples and test'));
    expect(await screen.findByText('No sample logs yet.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run preview' })).toBeInTheDocument();
    await fireEvent.click(await part('History'));
    expect(await screen.findByText(/No changes recorded yet/)).toBeInTheDocument();
    for (const name of [
      'Paste a log', 'Add exception', 'Restore', 'Move to production', 'Move to test', 'Edit YAML', 'Duplicate as custom', 'Edit destinations', 'Change values', 'More actions',
    ]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByText(/cannot be restored/)).toBeNull();
  });

  it.each([
    ['detections', 'rule-detections', null],
    ['tuning', 'rule-tuning', null],
    ['definition', 'rule-looks', 'YAML'],
    ['history', 'rule-history', 'History'],
  ])('leads the old address ?tab=%s to its part', async (tab, id, opened) => {
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function () { scrolled.push(this.id); };
    at(tab);
    render(DetailPage);
    await waitFor(() => expect(scrolled).toContain(id));
    for (const name of ['YAML', 'Samples and test', 'History']) {
      expect(await part(name)).toHaveAttribute('aria-expanded', String(name === opened));
    }
  });

  it('says in words what it looks for, and shows the text on request', async () => {
    await withRule({ detection: { selection: { 'cs-uri|contains': ['/.env', '/.git'] }, condition: 'selection' } });
    render(DetailPage);
    expect(await screen.findByText('It fires on a log for which all of this is true.')).toBeInTheDocument();
    expect(screen.getByText('contains one of')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Rule YAML' })).toBeNull();
    await fireEvent.click(await part('YAML'));
    expect(screen.getByRole('region', { name: 'Rule YAML' })).toHaveTextContent('title: Scanner');
  });

  it('keeps an unsaved text while its part is closed, and says that it is there', async () => {
    as('owner');
    await withRule({ editable: true, supported: true, state: 'production' });
    render(DetailPage);
    await fireEvent.keyDown(await screen.findByRole('button', { name: 'More actions' }), { key: 'Enter' });
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit YAML' }));
    const text = await screen.findByRole('textbox', { name: 'Rule YAML' });
    await fireEvent.input(text, { target: { value: 'title: Scanner two' } });
    await fireEvent.click(await part('YAML'));
    expect(screen.queryByRole('textbox', { name: 'Rule YAML' })).toBeNull();
    expect(await part('YAML')).toHaveAccessibleDescription('You have unsaved changes');
    await fireEvent.click(await part('YAML'));
    expect(screen.getByRole('textbox', { name: 'Rule YAML' })).toHaveValue('title: Scanner two');
  });

  it('says why the text of a synced rule cannot be changed, and offers a copy', async () => {
    as('owner');
    await withRule({ source: 'sigmahq' });
    render(DetailPage);
    await fireEvent.click(await part('YAML'));
    expect(await screen.findByText(/comes from SigmaHQ, so its text cannot be changed here/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit YAML' })).toBeNull();
    // It cannot run either: a copy is the one thing to do.
    expect(screen.getAllByRole('button', { name: 'Duplicate as custom' }).length).toBeGreaterThan(0);
  });

  it('opens a detection in the side panel, where its log can become a sample', async () => {
    as('owner');
    await withRule({ state: 'production', supported: true, hits7d: 3 });
    h.groups.mockResolvedValue({ groups: [group], total: 1 });
    h.list.mockResolvedValue({ detections: [event], total: 3 });
    h.addSample.mockResolvedValue({});
    render(DetailPage);
    expect(await screen.findByRole('list', { name: 'Detections in each of the last 7 days' })).toBeInTheDocument();
    const link = await screen.findByRole('link', { name: /203\.0\.113\.7/ });
    expect(link).toHaveAttribute('href', '/dashboard/security/detections/d1');
    await fireEvent.click(link);
    const panel = await screen.findByRole('dialog');
    await fireEvent.click(await within(panel).findByRole('button', { name: 'must not match' }));
    expect(h.addSample).toHaveBeenCalledWith('r1', 'org-1', { logId: 'l1', projectId: 'p1', shouldMatch: false });
  });

  it('asks before a rule leaves test, and changes nothing when that is cancelled', async () => {
    as('owner');
    await withRule({ state: 'test', supported: true });
    render(DetailPage);
    await fireEvent.click(await screen.findByRole('button', { name: 'Move to production' }));
    const dialog = await screen.findByRole('alertdialog');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(h.updateRule).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: 'Move to production' })).toBeInTheDocument();
  });

  it('shows what was found in test for a rule in test, the linked alert and a removed source', async () => {
    await withRule({
      state: 'test',
      supported: true,
      sourceRemovedAt: '2026-12-20T10:00:00.000Z',
      linkedAlert: { id: 'a1', name: 'Scanner alert', enabled: false, pausedByState: true },
    });
    render(DetailPage);
    expect(await screen.findByText(/The source of this rule no longer has it/)).toBeInTheDocument();
    const box = await screen.findByRole('checkbox', { name: 'Made in test' });
    expect(box).toBeChecked();
    expect(screen.getByRole('link', { name: 'All in Detections' })).toBeInTheDocument();
    await waitFor(() => expect(h.groups).toHaveBeenCalledWith(expect.objectContaining({ ruleIds: ['r1'], organizationId: 'org-1', test: true })));

    await fireEvent.click(box);
    await waitFor(() => expect(h.groups).toHaveBeenLastCalledWith(expect.objectContaining({ test: false, limit: 10, offset: 0 })));

    expect(await screen.findByRole('link', { name: 'Scanner alert' })).toBeInTheDocument();
    expect(screen.getByText(/It is paused because this rule is not in Production/)).toBeInTheDocument();
  });

  it('says why a rule is not supported and keeps it off', async () => {
    render(DetailPage);
    expect(await screen.findByText('count() is not supported')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'State of Scanner (not supported, cannot run)' })).toHaveTextContent('Off');
  });
});
