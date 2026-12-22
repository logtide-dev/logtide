import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/svelte';

const api = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('$lib/api/integrations', () => ({ integrationsAPI: api }));
vi.mock('$lib/api/projects', () => ({
  projectsAPI: { getProjects: vi.fn().mockResolvedValue({ projects: [{ id: 'p1', name: 'Shop' }] }) },
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import Page from './+page.svelte';
import { organizationStore } from '$lib/stores/organization';

const org = (role: 'owner' | 'admin' | 'member') =>
  ({ id: 'org-1', name: 'Acme', slug: 'acme', ownerId: 'u', role, createdAt: new Date(), updatedAt: new Date() }) as never;

const integration = { id: 'i1', provider: 'github', name: 'Code', account: 'octo', status: 'reconnect', createdAt: '' };

describe('integrations page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    organizationStore.clear();
    api.list.mockResolvedValue({ integrations: [], destinations: [], encryptionAvailable: true });
  });

  it('is for owners and admins: a member loads nothing', () => {
    organizationStore.setCurrentOrganization(org('member'));
    render(Page);
    expect(screen.getByText('Only organization owners and admins can manage integrations')).toBeInTheDocument();
    expect(api.list).not.toHaveBeenCalled();
  });

  it('says what to do without an encryption key and does not allow connecting', async () => {
    api.list.mockResolvedValue({ integrations: [], destinations: [], encryptionAvailable: false });
    organizationStore.setCurrentOrganization(org('admin'));
    render(Page);
    expect(await screen.findByText('No encryption key')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect a tracker' })).toBeDisabled();
  });

  it('shows Reconnect and the destination of each project', async () => {
    api.list.mockResolvedValue({
      integrations: [integration],
      destinations: [
        { projectId: 'p1', integrationId: 'i1', destinationId: 'acme/shop', destinationName: 'acme/shop', issueTypeId: null, issueTypeName: null, labels: [] },
      ],
      encryptionAvailable: true,
    });
    organizationStore.setCurrentOrganization(org('owner'));
    render(Page);
    expect(await screen.findByText('Reconnect')).toBeInTheDocument();
    expect(screen.getByText(/Code: acme\/shop/)).toBeInTheDocument();
  });
});
