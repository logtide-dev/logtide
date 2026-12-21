import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  beforeNavigate: vi.fn(),
  getProjects: vi.fn(),
  get: vi.fn(),
  update: vi.fn(),
  previewRows: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: h.goto, beforeNavigate: h.beforeNavigate }));
vi.mock('$app/state', () => ({ page: { params: { id: 'a' }, url: new URL('http://localhost/') } }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: h.getProjects } }));
vi.mock('$lib/api/log-pipeline', () => ({
  logPipelineAPI: { get: h.get, update: h.update, preview: vi.fn(), previewRows: h.previewRows },
}));

import Page from './+page.svelte';
import { authStore } from '$lib/stores/auth';
import { organizationStore } from '$lib/stores/organization';

const org = (role: 'owner' | 'member') => ({
  id: 'org-1',
  name: 'Acme',
  slug: 'acme',
  ownerId: 'user-1',
  role,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
});
const pipeline = (over: Record<string, unknown> = {}) => ({
  id: 'a',
  organizationId: 'org-1',
  projectId: 'p1',
  name: 'Nginx',
  description: null,
  enabled: true,
  steps: [{ type: 'grok', pattern: '%{WORD:x}' }],
  failures24h: { error: 0, timeout: 0, overload: 0 },
  ...over,
});

function leave(): boolean {
  const guard = h.beforeNavigate.mock.calls.at(-1)![0] as (nav: unknown) => void;
  const cancel = vi.fn();
  guard({
    cancel,
    willUnload: false,
    from: { url: { pathname: '/dashboard/settings/pipelines/a' } },
    to: { url: new URL('http://localhost/dashboard/logs') },
  });
  return cancel.mock.calls.length > 0;
}

const nameInput = () => screen.findByLabelText('Name *');
const save = () => fireEvent.click(screen.getByRole('button', { name: /Save changes/ }));

describe('edit pipeline page', () => {
  beforeEach(() => {
    Object.values(h).forEach((m) => m.mockReset());
    h.getProjects.mockResolvedValue({ projects: [{ id: 'p1', name: 'Checkout' }] });
    h.get.mockResolvedValue(pipeline());
    h.update.mockResolvedValue(pipeline({ name: 'Renamed' }));
    authStore.setAuth({ id: 'user-1', email: 'a@b.c', name: 'Test User' }, 'token-1');
    organizationStore.clear();
    organizationStore.setCurrentOrganization(org('owner') as never);
  });

  it('shows the project of the pipeline', async () => {
    render(Page);
    await nameInput();
    await waitFor(() => expect(screen.getByTestId('pipeline-scope').textContent).toContain('Project Checkout'));
  });

  it('stays on the page after saving, with nothing left to lose', async () => {
    render(Page);
    await fireEvent.input(await nameInput(), { target: { value: 'Renamed' } });
    expect(leave()).toBe(true);
    await save();
    await waitFor(() => expect(h.update).toHaveBeenCalled());
    await waitFor(() => expect(leave()).toBe(false));
    expect(h.goto).not.toHaveBeenCalled();
  });

  it('does not ask right after loading', async () => {
    render(Page);
    await nameInput();
    expect(leave()).toBe(false);
  });

  it('shows which step is wrong and keeps the draft', async () => {
    h.update.mockRejectedValue(new Error('Step 1: pattern is required'));
    render(Page);
    await fireEvent.input(await nameInput(), { target: { value: 'Renamed' } });
    await save();
    expect((await screen.findByRole('alert')).textContent).toContain('Step 1: pattern is required');
    expect(leave()).toBe(true);
  });

  it('lets a member read the steps and try the pipeline', async () => {
    organizationStore.setCurrentOrganization(org('member') as never);
    h.previewRows.mockResolvedValue({ rows: [], steps: [] });
    render(Page);
    expect(await nameInput()).toBeDisabled();
    expect(screen.getByLabelText('Grok pattern')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Save changes|Add step/ })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(h.previewRows).toHaveBeenCalledWith('org-1', 'p1', pipeline().steps, 20);
  });

  it('offers to try again when the pipeline cannot be loaded', async () => {
    h.get.mockRejectedValueOnce(new Error('Server is down'));
    render(Page);
    await screen.findByText('Server is down');
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await nameInput()).toHaveValue('Nginx');
  });

  it('shows the failures of the last 24 hours', async () => {
    h.get.mockResolvedValue(pipeline({ failures24h: { error: 0, timeout: 3, overload: 0 } }));
    render(Page);
    await nameInput();
    expect(screen.getByTestId('pipeline-failures').textContent).toContain('3 timeouts');
  });
});
