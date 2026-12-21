import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';

vi.mock('$lib/api/projects', () => ({
  ProjectsAPI: class {
    updateProject = vi.fn();
  },
}));
vi.mock('$lib/utils/auth', () => ({ getAuthToken: () => 'token' }));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

import StatusPageAccess from './StatusPageAccess.svelte';
import type { Project } from '@logtide/shared';

function renderAccess(extra: Partial<Project>) {
  const project = {
    id: 'p1',
    organizationId: 'org-1',
    name: 'Shop',
    slug: 'shop',
    statusPageVisibility: 'password',
    ...extra,
  } as Project;
  return render(StatusPageAccess, {
    props: { orgId: 'org-1', orgSlug: 'acme', project, onProjectChanged: vi.fn() },
  });
}

describe('StatusPageAccess password state', () => {
  it('says when no password is set', () => {
    renderAccess({ statusPagePasswordSet: false });
    expect(screen.getByTestId('password-state').textContent).toMatch(/No password is set/);
  });

  it('says when a password is set', () => {
    renderAccess({ statusPagePasswordSet: true });
    expect(screen.getByTestId('password-state').textContent).toMatch(/A password is set/);
  });

  it('refuses a password shorter than 8 characters before calling the API', async () => {
    renderAccess({ statusPagePasswordSet: false });
    await fireEvent.input(screen.getByLabelText('Status page password'), { target: { value: 'short' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save password' }));
    expect(await screen.findByText(/at least 8 characters/)).toBeInTheDocument();
  });
});
