import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  beforeNavigate: vi.fn(),
  getProjects: vi.fn(),
  get: vi.fn(),
  update: vi.fn(),
  previewRows: vi.fn(),
  parseYaml: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: h.goto, beforeNavigate: h.beforeNavigate }));
vi.mock('$app/state', () => ({ page: { params: { id: 'a' }, url: new URL('http://localhost/') } }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: h.getProjects } }));
vi.mock('$lib/api/log-pipeline', () => ({
  logPipelineAPI: {
    get: h.get,
    update: h.update,
    preview: vi.fn(),
    previewRows: h.previewRows,
    parseYaml: h.parseYaml,
  },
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

  async function importYaml(text: string) {
    await fireEvent.click(screen.getByRole('button', { name: 'Import YAML' }));
    await fireEvent.input(await screen.findByLabelText('Pipeline YAML'), { target: { value: text } });
    await fireEvent.click(screen.getByRole('button', { name: 'Load into form' }));
  }

  it('loads a YAML file into the form as unsaved changes', async () => {
    h.parseYaml.mockResolvedValue({ name: 'From file', steps: [{ type: 'grok', pattern: '%{INT:n}' }] });
    render(Page);
    await nameInput();
    await importYaml('the yaml');

    await waitFor(() => expect(screen.getByLabelText('Name *')).toHaveValue('From file'));
    expect(h.parseYaml).toHaveBeenCalledWith('org-1', 'the yaml');
    expect(screen.getByLabelText('Grok pattern')).toHaveValue('%{INT:n}');
    expect(h.update).not.toHaveBeenCalled();
    expect(leave()).toBe(true);
  });

  it('leaves the form as it is when the YAML is wrong', async () => {
    h.parseYaml.mockRejectedValue(new Error('Invalid pipeline steps: Step 1: pattern is required'));
    render(Page);
    await nameInput();
    await importYaml('bad');

    expect((await screen.findByRole('alert')).textContent).toContain('Step 1: pattern is required');
    expect(screen.getByLabelText('Grok pattern')).toHaveValue('%{WORD:x}');
    expect(leave()).toBe(false);
  });

  it('keeps working on its organization when the user switches and stays', async () => {
    h.previewRows.mockResolvedValue({ rows: [], steps: [] });
    render(Page);
    await fireEvent.input(await nameInput(), { target: { value: 'Renamed' } });

    organizationStore.setCurrentOrganization({ ...org('member'), id: 'org-2' } as never);
    await waitFor(() => expect(h.goto).toHaveBeenCalledWith('/dashboard/settings/pipelines'));
    // The navigation is stopped by the guard: the page is still here, with its own role.
    await fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(h.previewRows).toHaveBeenCalledWith('org-1', 'p1', expect.anything(), 20);
    await save();
    await waitFor(() => expect(h.update).toHaveBeenCalledWith('a', 'org-1', expect.anything()));

    // Coming back does not reload over the draft.
    organizationStore.setCurrentOrganization(org('owner') as never);
    expect(h.get).toHaveBeenCalledTimes(1);
  });
});
