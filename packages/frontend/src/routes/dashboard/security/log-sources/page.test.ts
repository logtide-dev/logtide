import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  listMappings: vi.fn(),
  suggestions: vi.fn(),
  listAliases: vi.fn(),
  proxies: vi.fn(),
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/api/sigma-tuning', () => ({ sigmaTuningAPI: h, proxyAPI: { get: h.proxies } }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: async () => ({ projects: [] }) } }));

import Page from './+page.svelte';
import { page } from '$app/state';
import { goto } from '$app/navigation';
import { organizationStore } from '$lib/stores/organization';

const open = (query: string, role = 'admin') => {
  (page as { url: URL }).url = new URL(`http://localhost/dashboard/security/log-sources${query}`);
  organizationStore.setCurrentOrganization({ id: 'org-1', name: 'Acme', slug: 'acme', role } as never);
  render(Page);
};

beforeEach(() => {
  localStorage.clear();
  h.listMappings.mockReset().mockResolvedValue({ mappings: [] });
  h.suggestions.mockReset().mockResolvedValue({ suggestions: [], complete: true });
  h.listAliases.mockReset().mockResolvedValue({ builtIn: [], aliases: [] });
  h.proxies.mockReset().mockResolvedValue({ proxyIps: ['10.0.0.1'] });
});

describe('log sources page', () => {
  it('has everything on one page, and one second bar that is no tab bar', async () => {
    open('');
    expect(await screen.findByText('No log source confirmed yet')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Suggestions' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Your field names' })).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Proxies' }));
    expect(goto).toHaveBeenCalledWith('?tab=proxies', expect.anything());
  });

  it('still opens the proxies from their old address', async () => {
    open('?tab=proxies');
    expect(await screen.findByText('10.0.0.1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Proxies' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('opens the dialog from the header, and gives members none', async () => {
    open('');
    await fireEvent.click(await screen.findByRole('button', { name: 'Add log source' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('is read only for members', async () => {
    open('', 'member');
    expect(await screen.findByText('Only owners and admins can change log sources')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add log source' })).toBeNull();
    expect(h.suggestions).not.toHaveBeenCalled();
  });
});
