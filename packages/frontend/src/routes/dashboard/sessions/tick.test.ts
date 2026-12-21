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

const h = vi.hoisted(() => ({ listSessions: vi.fn() }));
vi.mock('$lib/api/sessions', () => ({ sessionsAPI: h }));
vi.mock('$lib/api/projects', () => ({
  ProjectsAPI: class {
    getProjects = vi.fn().mockResolvedValue({ projects: [{ id: 'p1', name: 'One' }] });
  },
}));

vi.mock('$lib/api/capabilities', () => ({ listCapabilities: vi.fn().mockResolvedValue({}) }));
vi.mock('$lib/api/auth', () => ({ authAPI: { getAuthConfig: vi.fn().mockResolvedValue({}) } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/stores/organization', async () => {
  const { writable } = await import('svelte/store');
  return { currentOrganization: writable({ id: 'org1', name: 'Org' }) };
});

import { page } from '$app/state';
import { scopeStore } from '$lib/stores/scope';
import Page from './+page.svelte';

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('logtide:auto-refresh:sessions', '10000');
  (page as { url: URL }).url = new URL('http://localhost/dashboard/sessions');
  scopeStore.set({ projectIds: ['p1'], range: { kind: 'preset', preset: '24h' } });
});

describe('sessions ticks', () => {
  it('a good tick clears an earlier error', async () => {
    h.listSessions.mockRejectedValueOnce(new Error('first failed'));
    h.listSessions.mockResolvedValue({
      sessions: [{ projectId: 'p1', sessionId: 'sess-1', service: 'web', firstEvent: '2026-01-01T10:00:00Z', durationMs: 1, eventCount: 1, errorCount: 0 }],
    });
    render(Page);
    await screen.findByText('first failed');
    poll.tick();
    await screen.findByText('sess-1');
    expect(screen.queryByText('first failed')).toBeNull();
  });

  it('a tick leaves a load in flight alone', async () => {
    h.listSessions.mockReset().mockReturnValue(new Promise(() => {}));
    render(Page);
    await waitFor(() => expect(h.listSessions).toHaveBeenCalledTimes(1));
    poll.tick();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.listSessions).toHaveBeenCalledTimes(1);
  });
});
