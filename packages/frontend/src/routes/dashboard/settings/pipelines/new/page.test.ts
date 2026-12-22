import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  beforeNavigate: vi.fn(),
  getProjects: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  previewRows: vi.fn(),
  importYaml: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: h.goto, beforeNavigate: h.beforeNavigate }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: h.getProjects } }));
vi.mock('$lib/api/log-pipeline', () => ({
  logPipelineAPI: { list: h.list, create: h.create, preview: vi.fn(), previewRows: h.previewRows, importYaml: h.importYaml },
}));

import Page from './+page.svelte';
import { authStore } from '$lib/stores/auth';
import { organizationStore } from '$lib/stores/organization';
import { chooseSelectOption, openSelect } from '$lib/test-utils/select-field';

const org = {
  id: 'org-1',
  name: 'Acme',
  slug: 'acme',
  ownerId: 'user-1',
  role: 'owner',
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
};

/** Runs the guard of the page on a navigation away; true when it was stopped to ask. */
function leave(): boolean {
  const guard = h.beforeNavigate.mock.calls.at(-1)![0] as (nav: unknown) => void;
  const cancel = vi.fn();
  guard({
    cancel,
    willUnload: false,
    from: { url: { pathname: '/dashboard/settings/pipelines/new' } },
    to: { url: new URL('http://localhost/dashboard/logs') },
  });
  return cancel.mock.calls.length > 0;
}

const nameInput = () => screen.getByLabelText('Name *');

describe('new pipeline page', () => {
  beforeEach(() => {
    Object.values(h).forEach((m) => m.mockReset());
    h.getProjects.mockResolvedValue({
      projects: [
        { id: 'p1', name: 'Checkout' },
        { id: 'p2', name: 'Billing' },
      ],
    });
    h.list.mockResolvedValue({
      pipelines: [{ id: 'x', projectId: 'p1', name: 'Old', steps: [], enabled: true }],
      unreadableLogs24h: 0,
    });
    h.create.mockResolvedValue({ id: 'new-1', projectId: null, name: 'n', steps: [], enabled: true });
    authStore.setAuth({ id: 'user-1', email: 'a@b.c', name: 'Test User' }, 'token-1');
    organizationStore.clear();
    organizationStore.setCurrentOrganization(org as never);
  });

  it('disables the projects that already have a pipeline, with a link to it', async () => {
    render(Page);
    const link = await screen.findByRole('link', { name: 'Checkout' });
    expect(link).toHaveAttribute('href', '/dashboard/settings/pipelines/x');
    await openSelect(screen.getByRole('combobox', { name: /applies to/i }));
    expect(screen.getByRole('option', { name: 'Checkout' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('option', { name: 'Billing' })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('does not create a second organization-wide pipeline', async () => {
    h.list.mockResolvedValue({
      pipelines: [{ id: 'o', projectId: null, name: 'Org', steps: [], enabled: true }],
      unreadableLogs24h: 0,
    });
    render(Page);
    await screen.findByRole('link', { name: 'Organization-wide' });
    await fireEvent.input(nameInput(), { target: { value: 'n' } });
    expect(screen.getByRole('button', { name: 'Create pipeline' })).toBeDisabled();
  });

  it('asks before leaving with a draft, and not without one', async () => {
    render(Page);
    expect(leave()).toBe(false);
    await fireEvent.input(nameInput(), { target: { value: 'n' } });
    expect(leave()).toBe(true);
    expect(await screen.findByText('Discard unsaved changes?')).toBeInTheDocument();
  });

  it('opens the new pipeline after creating it, without asking', async () => {
    let stopped: boolean | undefined;
    h.goto.mockImplementation(() => void (stopped = leave()));
    render(Page);
    await fireEvent.input(nameInput(), { target: { value: 'n' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Create pipeline' }));
    await waitFor(() => expect(h.goto).toHaveBeenCalledWith('/dashboard/settings/pipelines/new-1'));
    expect(stopped).toBe(false);
  });

  it('shows which step is wrong and stays', async () => {
    h.create.mockRejectedValue(new Error('Step 2: pattern is required'));
    render(Page);
    await fireEvent.input(nameInput(), { target: { value: 'n' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Create pipeline' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Step 2: pattern is required');
    expect(h.goto).not.toHaveBeenCalled();
  });

  it('says in the import dialog what is wrong with the YAML', async () => {
    h.importYaml.mockRejectedValue(new Error('Invalid pipeline steps: Step 1: type "nonsense" is not known.'));
    render(Page);
    await fireEvent.click(screen.getByRole('button', { name: 'Import pipeline from YAML' }));
    await fireEvent.input(await screen.findByPlaceholderText(/name: my-pipeline/), {
      target: { value: 'steps: []' },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    expect((await screen.findByRole('alert')).textContent).toContain('type "nonsense" is not known');
    expect(h.goto).not.toHaveBeenCalled();
  });

  it('offers to try again when the project list cannot be loaded', async () => {
    h.getProjects.mockRejectedValueOnce(new Error('nope'));
    render(Page);
    await screen.findByText('Could not load projects.');
    await fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0]);
    await waitFor(() => expect(screen.queryByText('Could not load projects.')).toBeNull());
  });

  it('keeps a draft on its organization when the user switches and stays', async () => {
    h.list.mockResolvedValue({ pipelines: [], unreadableLogs24h: 0 });
    render(Page);
    await fireEvent.input(nameInput(), { target: { value: 'n' } });

    organizationStore.setCurrentOrganization({ ...org, id: 'org-2', role: 'member' } as never);
    await waitFor(() => expect(h.goto).toHaveBeenCalledWith('/dashboard/settings/pipelines'));
    // The navigation is stopped by the guard: the page is still here.
    await fireEvent.click(screen.getByRole('button', { name: 'Create pipeline' }));

    await waitFor(() => expect(h.create).toHaveBeenCalledWith('org-1', expect.anything()));
    expect(h.getProjects).not.toHaveBeenCalledWith('org-2');
  });

  it('tries the draft on logs of its organization', async () => {
    h.previewRows.mockResolvedValue({ rows: [], steps: [] });
    render(Page);
    await screen.findByRole('link', { name: 'Checkout' });
    await fireEvent.click(screen.getByRole('button', { name: /add step/i }));
    await chooseSelectOption(screen.getByRole('combobox', { name: 'Project' }), 'Billing');
    await fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(h.previewRows).toHaveBeenCalledWith('org-1', 'p2', expect.anything(), 20);
  });

  it('follows the organization when there is no draft', async () => {
    render(Page);
    await screen.findByRole('link', { name: 'Checkout' });
    organizationStore.setCurrentOrganization({ ...org, id: 'org-2' } as never);
    await waitFor(() => expect(h.getProjects).toHaveBeenCalledWith('org-2'));
    expect(h.goto).not.toHaveBeenCalled();
  });
});
