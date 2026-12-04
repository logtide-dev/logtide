import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/svelte';

const api = vi.hoisted(() => ({ listPersonal: vi.fn(), listForOrg: vi.fn() }));
vi.mock('$lib/api/access-tokens', () => ({ accessTokensAPI: api }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: vi.fn() } }));
vi.mock('$lib/api/organizations', () => ({ organizationsAPI: { getOrganizations: vi.fn() } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import Page from './+page.svelte';

describe('personal access tokens page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.listPersonal.mockResolvedValue({ tokens: [] });
  });

  it('loads the personal tokens', async () => {
    render(Page);
    expect(screen.getByRole('heading', { level: 1, name: 'Personal access tokens' })).toBeInTheDocument();
    expect(await screen.findByText('No access tokens yet')).toBeInTheDocument();
    expect(api.listPersonal).toHaveBeenCalled();
    expect(api.listForOrg).not.toHaveBeenCalled();
  });
});
