import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ get: vi.fn(), volumeStatus: vi.fn(), testSummary: vi.fn() }));
vi.mock('$lib/api/detectors', () => ({ detectorsAPI: h }));
vi.mock('$lib/api/sigma', () => ({ sigmaAPI: { listExceptions: async () => ({ exceptions: [] }) } }));
vi.mock('$lib/api/detections', () => ({ detectionsAPI: { groups: async () => ({ groups: [], total: 0 }) } }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: async () => ({ projects: [] }) } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn(), beforeNavigate: vi.fn() }));

// The page puts the status, its warnings and the services together.
import Page from '../../../routes/dashboard/security/detectors/[id]/+page.svelte';
import { organizationStore } from '$lib/stores/organization';
import { page } from '$app/state';

beforeEach(() => {
  localStorage.clear();
  organizationStore.setCurrentOrganization({ id: 'org-1', name: 'Acme', slug: 'acme', role: 'owner' } as never);
  (page as { params: Record<string, string> }).params = { id: 'd1' };
});

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const show = (lastPassAt: string | null, lastReceivingAt: string | null, startedMinutesAgo = 600, state = 'production') => {
  h.get.mockResolvedValue({
    id: 'd1', type: 'log_volume', name: 'Volume', projectId: null, state, severity: 'medium', opensIncident: false, channelIds: [],
    lastFiredAt: null, updatedAt: ago(startedMinutesAgo),
    config: { services: [{ projectId: 'p1', service: 'api' }], timezone: 'UTC', sensitivity: 'medium' },
  });
  h.volumeStatus.mockResolvedValue({
    services: [
      { projectId: 'p1', projectName: 'Shop', service: 'api', status: 'watching', readyAt: null, silence: 'told', open: [], delayMinutes: 0 },
    ],
    hold: null,
    unreadableSince: null,
    lastPassAt,
    lastReceivingAt,
    retention: { days: 90, shorterThanHistory: false },
  });
  render(Page);
  return waitFor(() => expect(screen.getByRole('region', { name: 'Watched services' })).toHaveTextContent('api'));
};

describe('is the volume detector really checking', () => {
  it('says when it last did and raises nothing when all is well', async () => {
    await show(ago(12), ago(1));
    expect(screen.getByText(/Last checked/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Watching, nothing unusual')).toBeInTheDocument();
  });

  it('waits for a detector just made, and warns if it is never checked', async () => {
    await show(null, ago(1), 2);
    expect(screen.getByText(/Not checked yet/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('warns about one never checked long after it was switched on', async () => {
    await show(null, ago(1), 120);
    expect(screen.getByRole('alert')).toHaveTextContent('never been checked');
    expect(screen.queryByText(/first check comes/)).not.toBeInTheDocument();
  });

  it('warns once when the checks are late, whatever else is missing', async () => {
    await show(ago(50), ago(90));
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent(/checks have stopped.*Since/);
    expect(screen.getByText('Nothing unusual when last judged')).toBeInTheDocument();
  });

  it('says why and since when a stretch is not judged', async () => {
    await show(ago(5), ago(40));
    expect(screen.getByRole('alert')).toHaveTextContent(/no sign that logs can be received.*Since/);
  });

  it('says nothing of checks for a detector that is off', async () => {
    await show(ago(5000), ago(1), 600, 'off');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/Last checked/)).not.toBeInTheDocument();
  });

  it('claims nothing about the checks when the status cannot be read', async () => {
    const shown = show(ago(5), ago(1));
    void shown.catch(() => {});
    h.volumeStatus.mockRejectedValue(new Error('no'));
    expect(await screen.findByText('Could not load the services')).toBeInTheDocument();
    expect(screen.queryByText(/Not checked yet/)).not.toBeInTheDocument();
  });
});
