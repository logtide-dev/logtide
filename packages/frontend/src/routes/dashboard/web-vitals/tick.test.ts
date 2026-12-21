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

const h = vi.hoisted(() => ({ getSummary: vi.fn() }));
vi.mock('$lib/api/web-vitals', () => ({ webVitalsAPI: h }));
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
  localStorage.setItem('logtide:auto-refresh:web-vitals', '30000');
  (page as { url: URL }).url = new URL('http://localhost/dashboard/web-vitals');
  scopeStore.set({ projectIds: ['p1'], range: { kind: 'preset', preset: '24h' } });
});

describe('web vitals ticks', () => {
  it('a good tick clears an earlier error', async () => {
    h.getSummary.mockRejectedValueOnce(new Error('first failed'));
    h.getSummary.mockResolvedValue({ sampleCount: 0, skipped: 0, truncated: false, metrics: [], routes: [] });
    render(Page);
    await screen.findByText('first failed');
    poll.tick();
    await waitFor(() => expect(screen.queryByText('first failed')).toBeNull());
  });
});
