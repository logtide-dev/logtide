import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ list: vi.fn(), getProjects: vi.fn() }));
vi.mock('$lib/api/detectors', () => ({ detectorsAPI: h }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: h.getProjects } }));

import Page from './+page.svelte';
import { organizationStore } from '$lib/stores/organization';

const as = (role: string) => {
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ id: 'org-1', name: 'Acme', slug: 'acme', role } as never);
};

const travel = {
  id: 'd1',
  type: 'impossible_travel',
  name: 'SSH travel',
  projectId: null,
  state: 'test',
  lastFiredAt: null,
  summary: { proposedAddresses: 2, proposedPlaces: 0 },
};

beforeEach(() => {
  localStorage.clear();
  h.list.mockReset().mockResolvedValue([travel]);
  h.getProjects.mockReset().mockResolvedValue({ projects: [] });
  as('owner');
});

describe('detectors list', () => {
  it('shows what waits for a decision, the state in words and a way to answer', async () => {
    render(Page);
    await waitFor(() => expect(screen.getByText(/2 addresses of "SSH travel"/)).toBeInTheDocument());
    expect(screen.getByRole('link', { name: /^Decide: / })).toHaveAttribute(
      'href',
      '/dashboard/security/detectors/d1#decisions',
    );
    expect(screen.getByText('Test')).toBeInTheDocument();
    expect(screen.getByText('Records only, tells nobody')).toBeInTheDocument();
    expect(screen.getByText('Impossible travel · Sign-ins in all projects')).toBeInTheDocument();
    expect(screen.getByText('Nothing yet')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /New detector/ })).toBeInTheDocument();
  });

  it('gives members no way to create', async () => {
    as('member');
    h.list.mockResolvedValue([]);
    render(Page);
    await waitFor(() => expect(screen.getByText('No detectors yet')).toBeInTheDocument());
    expect(screen.queryByRole('link', { name: /(new|create).*detector/i })).not.toBeInTheDocument();
  });

  it('says how many there can be, and why no more at the limit', async () => {
    const { unmount } = render(Page);
    expect(await screen.findByText('1 of 20 detectors')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /New detector/ })).toBeInTheDocument();
    unmount();

    h.list.mockResolvedValue(Array.from({ length: 20 }, (_, i) => ({ ...travel, id: `d${i}`, name: `Travel ${i}`, summary: null })));
    render(Page);
    expect(await screen.findByText('20 of 20 detectors: delete one to create another')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /New detector/ })).toBeDisabled();
    expect(screen.queryByRole('link', { name: /New detector/ })).not.toBeInTheDocument();
  });

  it('offers to retry when loading fails', async () => {
    h.list.mockRejectedValue(new Error('boom'));
    render(Page);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('boom'));
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('says what stands out in a volume detector, and finds one by name', async () => {
    const volume = { ...travel, id: 'd2', type: 'log_volume', name: 'Order intake', state: 'production', summary: { services: 2, watching: 1, learning: 1, anomalous: 1, held: null } };
    h.list.mockResolvedValue([travel, volume]);
    render(Page);
    expect(await screen.findByText('1 out of line now, 1 still learning')).toBeInTheDocument();
    expect(screen.getByText('Log volume · How much 2 services write')).toBeInTheDocument();
    await fireEvent.input(screen.getByRole('searchbox', { name: 'Search detectors' }), { target: { value: 'order' } });
    expect(screen.queryByRole('link', { name: 'SSH travel' })).not.toBeInTheDocument();
    expect(screen.getByText('1 detector')).toBeInTheDocument();
  });
});
