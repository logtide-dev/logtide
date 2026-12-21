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
  getMatches: vi.fn(),
  listExceptions: vi.fn(),
  listPacks: vi.fn(),
  getSigmaRuleChannels: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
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

const match = (id: string) => ({
  id,
  time: '2026-10-01T10:00:00.000Z',
  service: 'web',
  logMessage: `match ${id}`,
  severity: 'high',
  projectId: 'p1',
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
  h.getMatches.mockImplementation(async (_id, _org, o) => ({ matches: [match(`at-${o.offset}`)], total: 50 }));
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
  it('reloads the matches page on screen and keeps it when the tick fails', async () => {
    render(DetailPage);
    await screen.findAllByText('match at-0');
    await fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findAllByText('match at-20');

    h.getMatches.mockClear();
    poll.tick();
    await waitFor(() => expect(h.getMatches).toHaveBeenCalledTimes(1));
    expect(h.getMatches.mock.calls[0][2].offset).toBe(20);
    await settle();
    expect(h.listExceptions).toHaveBeenCalledTimes(1);

    h.getRuleDetail.mockRejectedValueOnce(new Error('tick failed'));
    h.getMatches.mockRejectedValueOnce(new Error('tick failed'));
    poll.tick();
    await settle();
    expect(screen.queryByText('tick failed')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Brute force' })).toBeInTheDocument();
    expect(screen.getAllByText('match at-20').length).toBeGreaterThan(0);
  });
});
