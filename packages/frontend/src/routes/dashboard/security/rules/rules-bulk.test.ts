import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  listRules: vi.fn(),
  bulk: vi.fn(),
  matchingRules: vi.fn(),
  success: vi.fn(),
  successWithAction: vi.fn(),
  error: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/api/sigma', () => ({
  sigmaAPI: { listRules: h.listRules, bulk: h.bulk },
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
    rules: [item('a'), item('b', { enabled: true }), item('c', { supported: false })],
    total: 3,
  });
  h.bulk.mockResolvedValue({ affected: 1, unsupported: ['c'] });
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

  it('says what a bulk change did and can put back only what changed', async () => {
    render(ListPage);
    await fireEvent.click((await screen.findAllByRole('checkbox', { name: 'Select all rows' }))[0]);
    await fireEvent.click(screen.getByRole('button', { name: 'Enable' }));

    await waitFor(() => expect(h.successWithAction).toHaveBeenCalled());
    expect(h.bulk).toHaveBeenCalledWith('org-1', ['a', 'b', 'c'], 'enable');
    const [message, action] = h.successWithAction.mock.calls[0];
    expect(message).toBe('1 rule enabled. 1 rule not supported and left off.');

    action.onClick();
    await waitFor(() => expect(h.bulk).toHaveBeenLastCalledWith('org-1', ['a'], 'disable'));
  });
});

describe('rules page, everything that matches', () => {
  it('selects every matching rule, says how many and changes them all', async () => {
    h.listRules.mockResolvedValue({ rules: [item('a'), item('b', { enabled: true })], total: 3000 });
    h.matchingRules.mockResolvedValue({
      rules: Array.from({ length: 3000 }, (_, i) => ({ id: `r${i}`, enabled: i % 2 === 0, supported: true })),
      truncated: false,
    });
    h.bulk.mockResolvedValue({ affected: 1500 });
    render(ListPage);
    await fireEvent.click((await screen.findAllByRole('checkbox', { name: 'Select all rows' }))[0]);
    await fireEvent.click(screen.getByRole('button', { name: 'Select all 3,000 matching rules' }));
    expect(await screen.findByText('3,000 selected')).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Disable' }));
    await waitFor(() => expect(h.successWithAction).toHaveBeenCalled());
    expect(h.bulk.mock.calls[0][1]).toHaveLength(3000);
    expect(h.successWithAction.mock.calls[0][0]).toBe('1,500 rules disabled');
    h.successWithAction.mock.calls[0][1].onClick();
    await waitFor(() => expect(h.bulk).toHaveBeenCalledTimes(2));
    expect(h.bulk.mock.calls[1][1]).toHaveLength(1500);
  });

  it('opens a ready view and asks the API with its filters', async () => {
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/rules?quiet=true&fired=false');
    render(ListPage);
    await waitFor(() => expect(h.listRules).toHaveBeenCalled());
    expect(h.listRules.mock.calls[0][0]).toMatchObject({ quiet: true, fired: false, category: ['security'] });
    expect(screen.getByRole('button', { name: 'Never fired', pressed: false })).toBeInTheDocument();
  });
});
