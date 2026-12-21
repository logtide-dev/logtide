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

const h = vi.hoisted(() => ({ getErrorGroupById: vi.fn(), getErrorGroupTrends: vi.fn() }));

vi.mock('$lib/api/capabilities', () => ({
  listCapabilities: vi.fn().mockResolvedValue({ 'errors.enabled': { kind: 'boolean', enabled: true } }),
}));
vi.mock('$lib/api/auth', () => ({ authAPI: { getAuthConfig: vi.fn().mockResolvedValue({}) } }));
vi.mock('$lib/api/exceptions', async (orig) => ({
  ...(await orig<typeof import('$lib/api/exceptions')>()),
  getErrorGroupById: h.getErrorGroupById,
  getErrorGroupTrends: h.getErrorGroupTrends,
  getDuplicateErrorGroups: vi.fn().mockResolvedValue([]),
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/components/app/ScopeBar.svelte', async () => ({
  default: (await import('../../../../test-stubs/ScopeBar.stub.svelte')).default,
}));
vi.mock('$lib/stores/organization', async () => {
  const { writable } = await import('svelte/store');
  return { currentOrganization: writable({ id: 'org1', name: 'Org' }) };
});

import { page } from '$app/state';
import DetailPage from './+page.svelte';

const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('logtide:auto-refresh:error-detail', '10000');
  (page as { params: Record<string, string>; url: URL }).params = { id: 'g1' };
  (page as { url: URL }).url = new URL('http://localhost/dashboard/errors/g1');
  h.getErrorGroupById.mockReset().mockResolvedValue(null);
  h.getErrorGroupTrends.mockReset().mockResolvedValue({ trends: {} });
});

describe('error detail ticks', () => {
  it('a tick during the first load does not discard it', async () => {
    let answer!: (v: null) => void;
    h.getErrorGroupById.mockReturnValueOnce(new Promise((r) => (answer = r)));
    render(DetailPage);
    await waitFor(() => expect(h.getErrorGroupById).toHaveBeenCalledTimes(1));
    await settle();
    poll.tick();
    await settle();
    answer(null);
    expect(await screen.findByText('Error not found')).toBeInTheDocument();
  });

  it('a tick after a failed first load loads everything again', async () => {
    h.getErrorGroupById.mockRejectedValueOnce(new Error('first failed'));
    render(DetailPage);
    await screen.findByText('first failed');
    poll.tick();
    expect(await screen.findByText('Error not found')).toBeInTheDocument();
    expect(screen.queryByText('first failed')).toBeNull();
  });
});
