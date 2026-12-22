import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  listMappings: vi.fn(),
  suggestions: vi.fn(),
  listAliases: vi.fn(),
  proxies: vi.fn(),
}));
vi.mock('$lib/api/sigma-tuning', () => ({ sigmaTuningAPI: h, proxyAPI: { get: h.proxies } }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: async () => ({ projects: [] }) } }));

import Page from './+page.svelte';
import { page } from '$app/state';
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
  const part = (name: string) => screen.getByRole('button', { name });

  it('has the log sources first, and the fine tuning closed below them', async () => {
    open('');
    expect(await screen.findByText('No log source confirmed yet')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Suggestions' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Fine tuning' })).toBeInTheDocument();
    for (const name of ['Field names', 'Proxies']) expect(part(name)).toHaveAttribute('aria-expanded', 'false');
    expect(h.listAliases).not.toHaveBeenCalled();
    await fireEvent.click(part('Field names'));
    expect(await screen.findByRole('heading', { name: 'Your field names' })).toBeInTheDocument();
    expect(h.proxies).not.toHaveBeenCalled();
  });

  it.each([
    ['fields', 'Field names', 'Proxies', 'Your field names'],
    ['proxies', 'Proxies', 'Field names', '10.0.0.1'],
  ])('still opens ?tab=%s at its part', async (tab, name, other, text) => {
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function () { scrolled.push(this.id); };
    open(`?tab=${tab}`);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(part(name)).toHaveAttribute('aria-expanded', 'true');
    expect(part(other)).toHaveAttribute('aria-expanded', 'false');
    await waitFor(() => expect(scrolled).toContain(tab === 'fields' ? 'field-names' : 'proxies'));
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
