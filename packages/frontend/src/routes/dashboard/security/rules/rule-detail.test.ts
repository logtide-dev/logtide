import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ getRuleDetail: vi.fn(), getMatches: vi.fn() }));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/api/sigma-testing', () => ({
  sigmaTestingAPI: {
    listSamples: async () => ({ samples: [], max: 20 }),
    listVersions: async () => ({ versions: [] }),
  },
}));
vi.mock('$lib/api/sigma', () => ({
  sigmaAPI: {
    getRuleDetail: h.getRuleDetail,
    getMatches: h.getMatches,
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

beforeEach(() => {
  localStorage.clear();
  organizationStore.setCurrentOrganization({
    id: 'org-1', name: 'Acme', slug: 'acme', ownerId: 'u', role: 'member',
    retentionDays: 90, createdAt: new Date(), updatedAt: new Date(),
  });
  (page as { params: Record<string, string> }).params = { id: 'r1' };
  h.getMatches.mockReset();
  h.getMatches.mockResolvedValue({ matches: [], total: 0 });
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

  it('gives a member the panels without any button the server refuses', async () => {
    render(DetailPage);
    expect(await screen.findByText('No sample logs yet.')).toBeInTheDocument();
    expect(await screen.findByText(/No changes recorded yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run preview' })).toBeInTheDocument();
    for (const name of ['Paste a log', 'Add exception', 'Restore', 'Move to production', 'Edit YAML']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByText(/cannot be restored/)).toBeNull();
  });

  it('shows the matches of test for a rule in test, the linked alert and a removed source', async () => {
    const base = (await h.getRuleDetail()).rule;
    h.getRuleDetail.mockResolvedValue({
      rule: {
        ...base,
        state: 'test',
        supported: true,
        sourceRemovedAt: '2026-12-20T10:00:00.000Z',
        linkedAlert: { id: 'a1', name: 'Scanner alert', enabled: false, pausedByState: true },
      },
    });
    render(DetailPage);
    expect(await screen.findByRole('link', { name: 'Scanner alert' })).toBeInTheDocument();
    expect(screen.getByText(/It is paused because this rule is not in Production/)).toBeInTheDocument();
    expect(screen.getByText(/The source of this rule no longer has it/)).toBeInTheDocument();
    const box = screen.getByRole('checkbox', { name: 'Show the matches made in test' });
    expect(box).toBeChecked();
    await waitFor(() => expect(h.getMatches).toHaveBeenCalledWith('r1', 'org-1', expect.objectContaining({ test: true })));

    await fireEvent.click(box);
    await waitFor(() => expect(h.getMatches).toHaveBeenLastCalledWith('r1', 'org-1', { limit: 20, offset: 0, days: 7 }));
  });

  it('says why a rule is not supported and keeps it off', async () => {
    render(DetailPage);
    expect(await screen.findByText('count() is not supported')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'State of Scanner (not supported, cannot run)' })).toHaveTextContent('Off');
  });
});
