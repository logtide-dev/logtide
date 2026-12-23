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

const h = vi.hoisted(() => ({ getAuditLog: vi.fn() }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/api/audit-log', () => ({
  getAuditLog: h.getAuditLog,
  getAuditLogActions: vi.fn().mockResolvedValue([]),
  exportAuditLogCsv: vi.fn(),
}));

import Page from './+page.svelte';
import { authStore } from '$lib/stores/auth';
import { organizationStore } from '$lib/stores/organization';

const org = (id: string) => ({ id, name: id, slug: id, role: 'owner' }) as never;
const answer = (email: string) => ({
  entries: [
    {
      id: email,
      time: '2026-10-01T10:00:00.000Z',
      organization_id: 'org-1',
      user_email: email,
      actor_type: 'user',
      outcome: 'success',
      action: 'org.ownership_transferred',
      category: 'user_management',
      metadata: null,
    },
  ],
  total: 1,
});

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('logtide:auto-refresh:audit-log', '10000');
  h.getAuditLog.mockReset();
  authStore.setAuth({ id: 'user-1', email: 'a@b.c', name: 'Test User' }, 'token-1');
  organizationStore.clear();
  organizationStore.setCurrentOrganization(org('org-1'));
});

describe('audit log loads', () => {
  it('drops a slow older answer', async () => {
    let slow!: (v: unknown) => void;
    h.getAuditLog.mockReturnValueOnce(new Promise((r) => (slow = r)));
    h.getAuditLog.mockResolvedValue(answer('new@example.com'));
    render(Page);
    await waitFor(() => expect(h.getAuditLog).toHaveBeenCalledTimes(1));
    organizationStore.setCurrentOrganization(org('org-2'));
    await screen.findByText(/new@example\.com/);
    slow(answer('old@example.com'));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText(/old@example\.com/)).toBeNull();
    expect(screen.getByText(/new@example\.com/)).toBeInTheDocument();
  });

  it('a good tick clears an earlier error', async () => {
    h.getAuditLog.mockRejectedValueOnce(new Error('first failed'));
    h.getAuditLog.mockResolvedValue(answer('new@example.com'));
    render(Page);
    await screen.findByText('first failed');
    poll.tick();
    await screen.findByText(/new@example\.com/);
    expect(screen.queryByText('first failed')).toBeNull();
  });
});
