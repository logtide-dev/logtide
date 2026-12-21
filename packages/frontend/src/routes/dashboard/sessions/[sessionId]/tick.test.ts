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

const h = vi.hoisted(() => ({ getSessionEvents: vi.fn() }));
vi.mock('$lib/api/sessions', () => ({ sessionsAPI: h }));

vi.mock('$lib/api/capabilities', () => ({ listCapabilities: vi.fn().mockResolvedValue({}) }));
vi.mock('$lib/api/auth', () => ({ authAPI: { getAuthConfig: vi.fn().mockResolvedValue({}) } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/stores/organization', async () => {
  const { writable } = await import('svelte/store');
  return { currentOrganization: writable({ id: 'org1', name: 'Org' }) };
});

import { page } from '$app/state';
import Page from './+page.svelte';

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('logtide:auto-refresh:session-detail', '10000');
  const p = page as unknown as { url: URL; params: Record<string, string> };
  p.url = new URL('http://localhost/dashboard/sessions/sess-1?project=p1');
  p.params = { sessionId: 'sess-1' };
});

describe('session detail ticks', () => {
  it('a good tick clears an earlier error', async () => {
    h.getSessionEvents.mockRejectedValueOnce(new Error('first failed'));
    h.getSessionEvents.mockResolvedValue({
      events: [{ id: 'e1', time: '2026-01-01T10:00:00.000Z', service: 'web', level: 'info', message: 'hello', traceId: 'trace-abc' }],
      window: null,
      truncated: false,
    });
    render(Page);
    await screen.findByText('first failed');
    poll.tick();
    await screen.findByRole('link', { name: /Trace trace-ab/ });
    expect(screen.queryByText('first failed')).toBeNull();
  });
});
