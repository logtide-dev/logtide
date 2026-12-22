import { openRowMenu } from '$lib/test-utils/row-menu';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  getProjects: vi.fn(),
  list: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: h.goto }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: h.getProjects } }));
vi.mock('$lib/api/log-pipeline', () => ({
  logPipelineAPI: { list: h.list, delete: vi.fn(), update: vi.fn() },
}));

import Page from './+page.svelte';
import { authStore } from '$lib/stores/auth';
import { organizationStore } from '$lib/stores/organization';

const org = (role: 'owner' | 'admin' | 'member') => ({
  id: 'org-1',
  name: 'Acme',
  slug: 'acme',
  ownerId: 'user-1',
  role,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
});

const pipe = (over: Record<string, unknown>) => ({
  id: 'a',
  organizationId: 'org-1',
  projectId: null,
  name: 'Nginx',
  description: null,
  enabled: true,
  steps: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

describe('pipelines list page', () => {
  beforeEach(() => {
    localStorage.clear();
    h.getProjects.mockReset();
    h.list.mockReset();
    h.getProjects.mockResolvedValue({ projects: [{ id: 'p1', name: 'Checkout' }] });
    h.list.mockResolvedValue({
      pipelines: [pipe({ id: 'a', name: 'Org pipe' }), pipe({ id: 'b', name: 'Proj pipe', projectId: 'p1' })],
      unreadableLogs24h: 0,
    });
    authStore.setAuth({ id: 'user-1', email: 'a@b.c', name: 'Test User' }, 'token-1');
    organizationStore.clear();
    organizationStore.setCurrentOrganization(org('owner') as never);
  });

  it('list badge shows the project name', async () => {
    render(Page);
    await screen.findByText('Proj pipe');
    await waitFor(() => {
      const badges = screen.getAllByTestId('pipeline-scope').map((b) => b.textContent?.trim());
      expect(badges).toEqual(['Organization-wide', 'Checkout']);
    });
  });

  it('precedence note is rendered', async () => {
    render(Page);
    const note = await screen.findByTestId('pipeline-precedence');
    expect(note.textContent).toContain(
      'A project pipeline runs instead of the organization-wide pipeline for that project. They are not chained.'
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Pipelines' })).toBeInTheDocument();
  });

  it('member cannot see New pipeline', async () => {
    organizationStore.setCurrentOrganization(org('member') as never);
    render(Page);
    await screen.findByText('Org pipe');
    expect(screen.queryByRole('button', { name: /New pipeline/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Actions for Org pipe' })).toBeNull();
    expect(screen.getByTestId('read-only-notice').textContent).toContain('log pipelines');
  });

  it('member can open a pipeline to view its steps', async () => {
    organizationStore.setCurrentOrganization(org('member') as never);
    render(Page);
    await screen.findByText('Org pipe');
    expect(screen.queryByRole('button', { name: 'Actions for Org pipe' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'View Org pipe' }));
    expect(h.goto).toHaveBeenCalledWith('/dashboard/settings/pipelines/a');
  });

  it('owner has no View button, only Edit', async () => {
    render(Page);
    await screen.findByText('Org pipe');
    expect(screen.queryByRole('button', { name: 'View Org pipe' })).toBeNull();
    expect(await openRowMenu('Org pipe')).toEqual(['Edit', 'Delete']);
  });

  it('owner sees New pipeline and delete asks for confirmation', async () => {
    render(Page);
    await screen.findByText('Org pipe');
    expect(screen.getByRole('button', { name: /New pipeline/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Actions for Org pipe' })).toBeInTheDocument();
  });

  it('shows the failures of the last 24 hours only when there are some', async () => {
    h.list.mockResolvedValue({
      pipelines: [
        pipe({ id: 'a', name: 'Bad', failures24h: { error: 2, timeout: 1, overload: 0 } }),
        pipe({ id: 'b', name: 'Good', projectId: 'p1', failures24h: { error: 0, timeout: 0, overload: 0 } }),
      ],
      unreadableLogs24h: 0,
    });
    render(Page);
    await screen.findByText('Bad');
    const lines = screen.getAllByTestId('pipeline-failures');
    expect(lines).toHaveLength(1);
    expect(lines[0].textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Failed steps in the last 24 hours: 2 errors, 1 timeout'
    );
  });

  it('says the pipeline is only for new logs', async () => {
    render(Page);
    expect((await screen.findByTestId('pipeline-timing')).textContent).toContain('Logs already stored are not changed');
  });

  it('offers to try again when pipelines or projects cannot be loaded', async () => {
    h.list.mockRejectedValueOnce(new Error('List is down'));
    h.getProjects.mockRejectedValueOnce(new Error('nope'));
    render(Page);
    await screen.findByText('List is down');
    await screen.findByText('Could not load projects.');
    for (const button of screen.getAllByRole('button', { name: 'Try again' })) await fireEvent.click(button);
    await screen.findByText('Org pipe');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull());
  });

  it('says for how many logs pipelines could not be read, only when there are some', async () => {
    const view = render(Page);
    await screen.findByText('Org pipe');
    expect(screen.queryByText(/Pipelines could not be read/)).toBeNull();
    view.unmount();

    h.list.mockResolvedValue({ pipelines: [], unreadableLogs24h: 12 });
    render(Page);
    expect(await screen.findByText('Pipelines could not be read for 12 logs in the last 24 hours')).toBeInTheDocument();
  });
});
