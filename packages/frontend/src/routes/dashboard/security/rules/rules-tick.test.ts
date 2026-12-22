import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

// Automatic ticks are fired by hand.
const poll = vi.hoisted(() => ({ tick: () => {} }));
vi.mock('$lib/utils/visible-polling', () => ({
  startVisiblePolling: (fn: () => void) => {
    poll.tick = fn;
    return () => {};
  },
}));

const h = vi.hoisted(() => ({
  listRules: vi.fn(),
  getRuleDetail: vi.fn(),
  groups: vi.fn(),
  list: vi.fn(),
  listExceptions: vi.fn(),
  listPacks: vi.fn(),
  getSigmaRuleChannels: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => import('$lib/components/shell/__stubs__/reactive-page.svelte'));
vi.mock('$lib/api/detections', async (original) => ({
  ...(await original<typeof import('$lib/api/detections')>()),
  detectionsAPI: { groups: h.groups, list: h.list },
}));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: async () => ({ projects: [] }) } }));
vi.mock('$lib/api/sigma', () => ({ sigmaAPI: h, SigmaApiError: class extends Error {} }));
vi.mock('$lib/api/detection-packs', () => ({ detectionPacksAPI: { listPacks: h.listPacks } }));
vi.mock('$lib/api/notification-channels', () => ({
  notificationChannelsAPI: { getSigmaRuleChannels: h.getSigmaRuleChannels },
}));

import ListPage from './+page.svelte';
import DetailPage from './[id]/+page.svelte';
import { page } from '$app/state';
import { organizationStore } from '$lib/stores/organization';

const settle = () => new Promise((r) => setTimeout(r, 0));

const rule = {
  id: 'r1',
  organizationId: 'org-1',
  title: 'Brute force',
  level: 'high',
  enabled: true,
  editable: false,
  source: 'custom',
  yaml: 'title: x',
  tags: [],
  sigmaId: null,
  hits7d: 0,
  lastFiredAt: null,
  mitreTactics: [],
  mitreTechniques: [],
  author: null,
  date: null,
  description: null,
  status: null,
};

const row = (service: string) => ({
  ruleId: 'r1', sourceKind: 'sigma', sigmaRuleId: 'r1', ruleTitle: 'Brute force', projectId: 'p1', service, severity: 'high', category: 'security',
  entity: null, incidentId: null, count: 1, from: '2026-10-01T10:00:00.000Z', to: '2026-10-01T10:00:00.000Z', latestDetectionId: service,
});

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('logtide:auto-refresh:security-rules', '10000');
  localStorage.setItem('logtide:auto-refresh:security-rule-detail', '10000');
  Object.values(h).forEach((m) => m.mockReset());
  h.listRules.mockResolvedValue({ rules: [rule], total: 1 });
  h.listPacks.mockResolvedValue({ packs: [] });
  h.listExceptions.mockResolvedValue({ exceptions: [] });
  h.getSigmaRuleChannels.mockResolvedValue([]);
  h.getRuleDetail.mockImplementation(async () => ({ rule: { ...rule } }));
  h.groups.mockImplementation(async (q) => ({ groups: [row(`at-${q.offset}`)], total: 50 }));
  (page as { url: URL }).url = new URL('http://localhost/dashboard/security/rules');
  (page as { params: Record<string, string> }).params = { id: 'r1' };
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ id: 'org-1', name: 'Acme', slug: 'acme', role: 'member' } as never);
});

describe('detection rules ticks', () => {
  it('a failed tick keeps the table, and a good one clears an earlier error', async () => {
    h.listRules.mockRejectedValueOnce(new Error('first failed'));
    render(ListPage);
    await screen.findByText('first failed');
    poll.tick();
    await screen.findAllByText('Brute force');
    expect(screen.queryByText('first failed')).toBeNull();

    h.listRules.mockRejectedValueOnce(new Error('tick failed'));
    poll.tick();
    await settle();
    expect(screen.queryByText('tick failed')).toBeNull();
    expect(screen.getAllByText('Brute force').length).toBeGreaterThan(0);
  });
});

describe('detection rule detail ticks', () => {
  it('reloads the page of detections on screen and keeps it when the tick fails', async () => {
    render(DetailPage);
    await screen.findAllByText('at-0');
    await fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findAllByText('at-20');

    h.groups.mockClear();
    poll.tick();
    await waitFor(() => expect(h.groups).toHaveBeenCalledTimes(1));
    expect(h.groups.mock.calls[0][0].offset).toBe(20);
    await settle();
    // The other tabs were not opened: nothing of them was read.
    expect(h.listExceptions).not.toHaveBeenCalled();

    h.getRuleDetail.mockRejectedValueOnce(new Error('tick failed'));
    h.groups.mockRejectedValueOnce(new Error('tick failed'));
    poll.tick();
    await settle();
    expect(screen.queryByText('tick failed')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Brute force' })).toBeInTheDocument();
    expect(screen.getAllByText('at-20').length).toBeGreaterThan(0);
  });
});
