import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  listRules: vi.fn(),
  getRuleDetail: vi.fn(),
  groups: vi.fn(),
  list: vi.fn(),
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
vi.mock('$lib/api/sigma', () => ({
  sigmaAPI: { listRules: h.listRules, getRuleDetail: h.getRuleDetail },
  SigmaApiError: class extends Error {},
}));
vi.mock('$lib/api/detection-packs', () => ({ detectionPacksAPI: { listPacks: h.listPacks } }));
vi.mock('$lib/api/notification-channels', () => ({
  notificationChannelsAPI: { getSigmaRuleChannels: h.getSigmaRuleChannels },
}));

import ListPage from './+page.svelte';
import DetailPage from './[id]/+page.svelte';
import { page } from '$app/state';
import { organizationStore } from '$lib/stores/organization';

const org = {
  id: 'org-1',
  name: 'Acme',
  slug: 'acme',
  ownerId: 'user-1',
  role: 'member' as const,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

beforeEach(() => {
  localStorage.clear();
  Object.values(h).forEach((m) => m.mockReset());
  h.listRules.mockResolvedValue({ rules: [], total: 0 });
  h.listPacks.mockResolvedValue({ packs: [] });
  h.groups.mockResolvedValue({ groups: [], total: 0 });
  h.getSigmaRuleChannels.mockResolvedValue([]);
  h.getRuleDetail.mockResolvedValue({
    rule: {
      id: 'r1',
      title: 'Brute force',
      level: 'high',
      enabled: true,
      editable: false,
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
    },
  });
  (page as { url: URL; params: Record<string, string> }).url = new URL('http://localhost/dashboard/security/rules');
  (page as { params: Record<string, string> }).params = { id: 'r1' };
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ ...org } as never);
});

describe('detection rules refresh control', () => {
  it('the button reloads the list', async () => {
    render(ListPage);
    await waitFor(() => expect(h.listRules).toHaveBeenCalled());
    h.listRules.mockClear();
    await fireEvent.click(await screen.findByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(h.listRules).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('refresh-interval')).toBeNull();
  });
});

describe('detection rule detail refresh control', () => {
  it('the button reloads the rule and its detections', async () => {
    render(DetailPage);
    await screen.findByRole('heading', { name: 'Brute force' });
    h.getRuleDetail.mockClear();
    h.groups.mockClear();
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(h.getRuleDetail).toHaveBeenCalledTimes(1));
    expect(h.groups).toHaveBeenCalledTimes(1);
  });
});
