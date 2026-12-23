import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ syncRuns: vi.fn(), syncEntries: vi.fn(), syncCsv: vi.fn() }));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/api/sigma-tuning', () => ({ sigmaTuningAPI: h }));

import Page from './+page.svelte';
import { page } from '$app/state';
import { organizationStore } from '$lib/stores/organization';

const run = {
  id: 'run-1', projectId: null, commitHash: 'abc', success: true, imported: 10, failed: 1, skipped: 2,
  unsupported: 3, startedAt: '2026-12-20T10:00:00.000Z', finishedAt: '2026-12-20T10:01:00.000Z',
};

beforeEach(() => {
  localStorage.clear();
  Object.values(h).forEach((m) => m.mockReset());
  h.syncRuns.mockResolvedValue({ runs: [run] });
  h.syncEntries.mockResolvedValue({
    entries: [{ status: 'unsupported', rule: 'a.yml', title: 'Counting', sigmaRuleId: 'r9', message: 'count() is not supported' }],
    total: 1,
  });
  organizationStore.setCurrentOrganization({
    id: 'org-1', name: 'Acme', slug: 'acme', ownerId: 'u', role: 'member',
    retentionDays: 90, createdAt: new Date(), updatedAt: new Date(),
  });
  (page as { url: URL }).url = new URL('http://localhost/dashboard/security/rules/sync-results?status=unsupported');
});

describe('sync results', () => {
  it('lists the rules that cannot run, why, and links to them', async () => {
    render(Page);
    expect(await screen.findByText('count() is not supported')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Counting' })).toHaveAttribute('href', '/dashboard/security/rules/r9');
    expect(screen.getByText('10 imported, 2 skipped, 1 failed, 3 left off because they cannot run')).toBeInTheDocument();
    expect(h.syncEntries.mock.calls[0]).toEqual([
      'run-1',
      { organizationId: 'org-1', status: 'unsupported', search: undefined, limit: 50, offset: 0 },
    ]);
  });

  it('says so when nothing was kept yet', async () => {
    h.syncRuns.mockResolvedValue({ runs: [] });
    render(Page);
    await waitFor(() => expect(screen.getByText('No sync results yet')).toBeInTheDocument());
  });
});
