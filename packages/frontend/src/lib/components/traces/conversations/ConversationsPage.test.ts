import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  getProjects: vi.fn(),
  getConversations: vi.fn(),
  getConversationTurns: vi.fn(),
  getConversationFilters: vi.fn(async () => ({ services: [], models: [] })),
}));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/api/projects', () => ({
  ProjectsAPI: class {
    getProjects = h.getProjects;
  },
}));
vi.mock('$lib/api/traces', () => ({
  tracesAPI: { getConversations: h.getConversations, getConversationTurns: h.getConversationTurns, getConversationFilters: h.getConversationFilters },
}));
vi.mock('$lib/stores/organization', async () => {
  const { writable } = await import('svelte/store');
  return { currentOrganization: writable({ id: 'org1', name: 'Org' }) };
});

import { page } from '$app/state';
import { scopeStore } from '$lib/stores/scope';
import ConversationsPage from './ConversationsPage.svelte';

const counts = { turns: 3, calls: 5, inputTokens: 1200, outputTokens: 300, errors: 0, firstAt: '2026-12-15T00:00:00.000Z', lastAt: '2026-12-15T01:00:00.000Z', sampled: false };

function visit(search = '') {
  (page as { url: URL }).url = new URL(`http://localhost/dashboard/traces/conversations${search}`);
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  visit();
  scopeStore.set({ projectIds: ['p1'], range: { kind: 'preset', preset: '24h' } });
  h.getProjects.mockResolvedValue({ projects: [{ id: 'p1', name: 'One' }] });
  h.getConversations.mockResolvedValue({
    conversations: [{ id: 'c1', preview: 'Where is it?', projectIds: ['p1'], firstProjectId: 'p1', ...counts }],
    total: 1,
  });
  h.getConversationTurns.mockResolvedValue({
    summary: counts,
    total: 0,
    turns: [],
    traceIds: [],
  });
});

describe('conversations page refresh', () => {
  it('the header button loads the list again, and the interval starts off', async () => {
    render(ConversationsPage);
    await screen.findByText('Where is it?');
    expect(screen.queryByTestId('refresh-interval')).toBeNull();
    expect(h.getConversations).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole('button', { name: /^Refresh/ })).toHaveLength(1);
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(h.getConversations).toHaveBeenCalledTimes(2));
  });

  it('the header button loads the open conversation again', async () => {
    visit('?id=c1');
    render(ConversationsPage);
    await waitFor(() => expect(h.getConversationTurns).toHaveBeenCalledTimes(1));
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(h.getConversationTurns).toHaveBeenCalledTimes(2));
  });
});
