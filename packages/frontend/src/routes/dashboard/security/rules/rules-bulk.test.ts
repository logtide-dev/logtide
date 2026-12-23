import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  listRules: vi.fn(),
  bulk: vi.fn(),
  updateRule: vi.fn(),
  matchingRules: vi.fn(),
  success: vi.fn(),
  successWithAction: vi.fn(),
  error: vi.fn(),
  testSummaries: vi.fn(),
}));
vi.mock('$lib/api/sigma-testing', () => ({ sigmaTestingAPI: { testSummaries: h.testSummaries } }));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/api/sigma', () => ({
  sigmaAPI: { listRules: h.listRules, bulk: h.bulk, updateRule: h.updateRule },
  SigmaApiError: class extends Error {},
}));
vi.mock('$lib/api/sigma-tuning', () => ({ sigmaTuningAPI: { matchingRules: h.matchingRules } }));
vi.mock('$lib/api/detection-packs', () => ({ detectionPacksAPI: { listPacks: async () => ({ packs: [] }) } }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: async () => ({ projects: [] }) } }));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: h.success, successWithAction: h.successWithAction, error: h.error },
}));

import ListPage from './+page.svelte';
import { page } from '$app/state';
import { organizationStore } from '$lib/stores/organization';

const item = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `Rule ${id}`,
  level: 'high',
  enabled: false,
  state: 'off',
  testHits7d: 0,
  supported: true,
  logsource: {},
  hits7d: 0,
  lastFiredAt: null,
  mitreTactics: [],
  source: 'custom',
  packId: null,
  ...over,
});

beforeEach(() => {
  localStorage.clear();
  Object.values(h).forEach((m) => m.mockReset());
  h.listRules.mockResolvedValue({
    rules: [
      item('a'), item('t', { state: 'test' }), item('b', { enabled: true, state: 'production' }),
      item('c', { supported: false }),
    ],
    total: 4,
  });
  h.bulk.mockResolvedValue({ affected: 2, unsupported: ['c'] });
  h.testSummaries.mockResolvedValue({
    summaries: [
      {
        ruleId: 't', title: 'Rule t', state: 'test', since: '2026-12-01T00:00:00.000Z',
        countedFrom: '2026-12-01T00:00:00.000Z', detections: 0, services: [], lastDetectionAt: null,
        incidents: 0, incidentsAtLeast: false,
      },
    ],
  });
  organizationStore.setCurrentOrganization({
    id: 'org-1', name: 'Acme', slug: 'acme', ownerId: 'u', role: 'owner',
    retentionDays: 90, createdAt: new Date(), updatedAt: new Date(),
  });
  (page as { url: URL }).url = new URL('http://localhost/dashboard/security/rules');
});

describe('rules page', () => {
  it('passes the state and project filters to the API', async () => {
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/rules?readiness=no_logs,bogus&project=p1');
    render(ListPage);
    await waitFor(() => expect(h.listRules).toHaveBeenCalled());
    expect(h.listRules.mock.calls[0][0]).toMatchObject({ readiness: ['no_logs'], projectId: 'p1' });
  });

  it('says what a bulk change did and puts each rule back in the state it had', async () => {
    render(ListPage);
    await fireEvent.click((await screen.findAllByRole('checkbox', { name: 'Select all rows' }))[0]);
    await fireEvent.click(screen.getByRole('button', { name: 'To production' }));

    // One of the four is in test: its figures come first, and nothing moves yet.
    expect(await screen.findByText('It never matched in test')).toBeInTheDocument();
    expect(screen.getByText('3 rules were not in test, so there is nothing to show for them.')).toBeInTheDocument();
    expect(h.testSummaries).toHaveBeenCalledWith('org-1', ['t']);
    expect(h.bulk).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: 'Move to production' }));

    await waitFor(() => expect(h.successWithAction).toHaveBeenCalled());
    expect(h.bulk).toHaveBeenCalledWith('org-1', ['a', 't', 'b', 'c'], 'set_state', 'production');
    const [message, action] = h.successWithAction.mock.calls[0];
    expect(message).toBe('2 rules moved to Production. 1 rule not supported and left as they were.');

    action.onClick();
    await waitFor(() => expect(h.bulk).toHaveBeenCalledTimes(3));
    expect(h.bulk.mock.calls.slice(1)).toEqual([
      ['org-1', ['a'], 'set_state', 'off'],
      ['org-1', ['t'], 'set_state', 'test'],
    ]);
  });
});

describe('rules page, a rule that cannot match', () => {
  it('warns before one of them goes to production, and moves it only when asked', async () => {
    h.listRules.mockResolvedValue({
      rules: [item('n', { readiness: { state: 'no_logs', missing: [], projects: 1, totalProjects: 1, checkedAt: '2026-12-22T00:00:00.000Z' } })],
      total: 1,
    });
    render(ListPage);
    await fireEvent.click((await screen.findAllByRole('checkbox', { name: 'Select all rows' }))[0]);
    await fireEvent.click(screen.getByRole('button', { name: 'To production' }));
    expect(await screen.findByText(/It cannot match your logs as they are now\. No logs of the kind/)).toBeInTheDocument();
    expect(h.testSummaries).not.toHaveBeenCalled();
    expect(h.bulk).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: 'Move to production' }));
    await waitFor(() => expect(h.bulk).toHaveBeenCalledWith('org-1', ['n'], 'set_state', 'production'));
  });
});

describe('rules page, everything that matches', () => {
  it('selects every matching rule, says how many and changes them all', async () => {
    h.listRules.mockResolvedValue({ rules: [item('a'), item('b', { enabled: true, state: 'production' })], total: 3000 });
    h.matchingRules.mockResolvedValue({
      rules: Array.from({ length: 3000 }, (_, i) => ({ id: `r${i}`, enabled: i % 2 === 0, state: i % 2 === 0 ? 'production' : 'off', supported: true })),
      truncated: false,
    });
    h.bulk.mockResolvedValue({ affected: 1500 });
    render(ListPage);
    await fireEvent.click((await screen.findAllByRole('checkbox', { name: 'Select all rows' }))[0]);
    await fireEvent.click(screen.getByRole('button', { name: 'Select all 3,000 matching rules' }));
    expect(await screen.findByText('3,000 selected')).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(h.successWithAction).toHaveBeenCalled());
    expect(h.bulk.mock.calls[0][1]).toHaveLength(3000);
    expect(h.successWithAction.mock.calls[0][0]).toBe('1,500 rules moved to Off');
    h.successWithAction.mock.calls[0][1].onClick();
    await waitFor(() => expect(h.bulk).toHaveBeenCalledTimes(2));
    expect(h.bulk.mock.calls[1][1]).toHaveLength(1500);
  });

  it('opens a ready view and asks the API with its filters', async () => {
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/rules?quiet=true&fired=false');
    render(ListPage);
    await waitFor(() => expect(h.listRules).toHaveBeenCalled());
    expect(h.listRules.mock.calls[0][0]).toMatchObject({ quiet: true, fired: false, category: ['security'] });
    await fireEvent.click(screen.getByRole('button', { name: /^View: Custom/ }));
    expect(screen.getByRole('button', { name: /^Never fired/, pressed: false })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Name of the view' })).toBeInTheDocument();
  });
});

describe('rules page, the state of one rule', () => {
  async function move(id: string, to: string) {
    await fireEvent.keyDown((await screen.findAllByRole('button', { name: `Actions for Rule ${id}` }))[0], { key: 'Enter' });
    await fireEvent.click(await screen.findByRole('menuitem', { name: to }));
  }

  it('changes from the row menu', async () => {
    h.updateRule.mockResolvedValue({});
    render(ListPage);
    await move('b', 'Turn off');
    await waitFor(() => expect(h.updateRule).toHaveBeenCalledWith('b', { organizationId: 'org-1', state: 'off' }));
    expect(await screen.findByRole('button', { name: 'Off: details for Rule b' })).toBeInTheDocument();
  });

  it('out of test only after its figures, and stays when cancelled', async () => {
    render(ListPage);
    await move('t', 'Move to production');
    expect(await screen.findByText('It never matched in test')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(h.updateRule).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'In test: details for Rule t', hidden: true })).toBeInTheDocument();
  });
});

describe('rules page header', () => {
  it('has one main action, and the rest in the menu', async () => {
    render(ListPage);
    expect(await screen.findByRole('button', { name: 'Sync from SigmaHQ' })).toBeInTheDocument();
    await fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
    expect((await screen.findAllByRole('menuitem')).map((i) => i.textContent?.trim())).toEqual([
      'Import a rule from YAML', 'Browse detection packs', 'Check again what can match', 'Export this list as CSV',
    ]);
  });

  it('gives a member only what a member can do', async () => {
    organizationStore.setCurrentOrganization({
      id: 'org-1', name: 'Acme', slug: 'acme', ownerId: 'u', role: 'member',
      retentionDays: 90, createdAt: new Date(), updatedAt: new Date(),
    });
    render(ListPage);
    expect(await screen.findByText('Only owners and admins can change rules')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sync from SigmaHQ' })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    await fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
    expect((await screen.findAllByRole('menuitem')).map((i) => i.textContent?.trim())).toEqual([
      'Browse detection packs', 'Export this list as CSV',
    ]);
  });
});
