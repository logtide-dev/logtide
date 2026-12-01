import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/svelte';

const api = vi.hoisted(() => ({ listForOrg: vi.fn() }));
vi.mock('$lib/api/access-tokens', () => ({ accessTokensAPI: api }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: vi.fn().mockResolvedValue({ projects: [] }) } }));
vi.mock('$lib/api/organizations', () => ({ organizationsAPI: {} }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import Page from './+page.svelte';
import { organizationStore } from '$lib/stores/organization';

const org = (role: 'owner' | 'admin' | 'member') =>
  ({ id: 'org-1', name: 'Acme', slug: 'acme', ownerId: 'u', role, createdAt: new Date(), updatedAt: new Date() }) as never;

describe('organization access tokens page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    organizationStore.clear();
    api.listForOrg.mockResolvedValue({ tokens: [] });
  });

  it('loads the organization tokens for an admin', async () => {
    organizationStore.setCurrentOrganization(org('admin'));
    render(Page);
    expect(screen.getByRole('heading', { level: 1, name: 'Access tokens' })).toBeInTheDocument();
    expect(await screen.findByText('No access tokens yet')).toBeInTheDocument();
    expect(api.listForOrg).toHaveBeenCalledWith('org-1');
  });

  it('tells a plain member the page is for owners and admins and loads nothing', () => {
    organizationStore.setCurrentOrganization(org('member'));
    render(Page);
    expect(screen.getByText('Only organization owners and admins can manage access tokens')).toBeInTheDocument();
    expect(api.listForOrg).not.toHaveBeenCalled();
  });

  it('shows the loading state, not the owners and admins message, until the organization is known', async () => {
    render(Page);
    expect(screen.getByTestId('access-tokens-loading')).toBeInTheDocument();
    expect(screen.queryByText('Only organization owners and admins can manage access tokens')).not.toBeInTheDocument();
    expect(api.listForOrg).not.toHaveBeenCalled();

    organizationStore.setCurrentOrganization(org('admin'));
    expect(await screen.findByText('No access tokens yet')).toBeInTheDocument();
    expect(screen.queryByTestId('access-tokens-loading')).not.toBeInTheDocument();
  });
});
