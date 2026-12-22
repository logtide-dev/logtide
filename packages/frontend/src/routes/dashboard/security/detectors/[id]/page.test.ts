import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  get: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  definitions: vi.fn(),
  preview: vi.fn(),
  addresses: vi.fn(),
  knownPlaces: vi.fn(),
  decideAddress: vi.fn(),
  removeAddress: vi.fn(),
  confirmPlace: vi.fn(),
  services: vi.fn(),
  volumeStatus: vi.fn(),
  getProjects: vi.fn(),
  testSummary: vi.fn(),
  listDetections: vi.fn(),
}));
vi.mock('$lib/api/sigma', () => ({ sigmaAPI: { listExceptions: async () => ({ exceptions: [] }) } }));
vi.mock('$lib/api/detections', () => ({ detectionsAPI: { list: h.listDetections } }));
vi.mock('$lib/api/detectors', () => ({ detectorsAPI: h }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: h.getProjects } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/components/notification-channels/ChannelSelector.svelte', async () => ({
  default: (await import('../../../../../test-stubs/ChannelSelectorStub.svelte')).default,
}));

import Page from './+page.svelte';
import { organizationStore } from '$lib/stores/organization';
import { page } from '$app/state';

const as = (role: string) => {
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ id: 'org-1', name: 'Acme', slug: 'acme', role } as never);
};

const detector = (state: string) => ({
  id: 'd1',
  type: 'impossible_travel',
  name: 'SSH travel',
  projectId: null,
  state,
  severity: 'high',
  opensIncident: true,
  channelIds: [],
  emailRecipients: [],
  lastFiredAt: null,
  config: {
    signIns: [{ query: 'q', userFields: ['u'], ipFields: ['i'], geoField: 'geo' }],
    maxSpeedKmh: 900,
    minDistanceKm: 500,
    excludedUsers: [],
    vpnRanges: [],
    officeRanges: [],
  },
});

beforeEach(() => {
  localStorage.clear();
  Object.values(h).forEach((m) => m.mockReset());
  h.getProjects.mockResolvedValue({ projects: [] });
  h.definitions.mockResolvedValue({ limits: 'limits', definitions: [] });
  h.knownPlaces.mockResolvedValue([]);
  h.addresses.mockResolvedValue([
    { id: 'a1', ip: '203.0.113.9', status: 'pending', users: 4, incidentId: 'i1', proposedAt: '2026-12-20T10:00:00Z' },
  ]);
  h.decideAddress.mockResolvedValue(undefined);
  h.listDetections.mockResolvedValue({ detections: [], total: 0 });
  h.testSummary.mockResolvedValue({
    ruleId: 'd1',
    countedFrom: '2026-12-01T00:00:00Z',
    detections: 3,
    incidents: 2,
    incidentsAtLeast: false,
    services: [{ service: 'sshd', detections: 3 }],
  });
  h.update.mockImplementation(async () => detector('production'));
  (page as { params: Record<string, string> }).params = { id: 'd1' };
  (page as { url: URL }).url = new URL('http://localhost/dashboard/security/detectors/d1');
  as('owner');
});

describe('detector page', () => {
  it('answers a waiting address only after saying what the answer does', async () => {
    h.get.mockResolvedValue(detector('test'));
    render(Page);
    await fireEvent.click(await screen.findByRole('button', { name: 'VPN or proxy: 203.0.113.9' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('would not be seen by this detector');
    expect(h.decideAddress).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Mark as VPN or proxy' }));
    await waitFor(() => expect(h.decideAddress).toHaveBeenCalledWith('org-1', 'd1', '203.0.113.9', 'vpn'));
  });

  it('asks before moving to Production, saying what it will do', async () => {
    h.get.mockResolvedValue(detector('test'));
    render(Page);
    await screen.findByText(/those would have opened 2 incidents/);
    expect(h.listDetections).toHaveBeenCalledWith(expect.objectContaining({ test: true, ruleIds: ['d1'] }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Move to Production' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('It will open security incidents');
    expect(dialog).toHaveTextContent('would have opened 2 incidents');
    expect(h.update).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Move to Production' }));
    await waitFor(() => expect(h.update).toHaveBeenCalledWith('org-1', 'd1', { state: 'production' }));
  });

  it('keeps a draft from starting until its settings are tried', async () => {
    h.get.mockResolvedValue(detector('draft'));
    h.preview.mockResolvedValue({ logs: 0, signIns: 0, users: 0, alerts: [], truncated: false, unreadable: { noUser: 0, noPlace: 0 } });
    render(Page);
    const start = await screen.findByRole('button', { name: 'Start in Test' });
    expect(start).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Move to Production' })).not.toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Try on the last 30 days' }));
    await waitFor(() => expect(start).not.toBeDisabled());
  });

  it('is read only for members', async () => {
    as('member');
    h.get.mockResolvedValue(detector('production'));
    render(Page);
    await waitFor(() => expect(screen.getByText('203.0.113.9')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /VPN or proxy/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Switch off|Save settings|Delete/ })).not.toBeInTheDocument();
  });

  it('shows the services of a volume detector with their state in words', async () => {
    h.get.mockResolvedValue({
      ...detector('test'),
      type: 'log_volume',
      config: { services: [{ projectId: 'p1', service: 'api' }], timezone: 'UTC', sensitivity: 'medium' },
    });
    h.services.mockResolvedValue({ services: [], previewBatch: 25 });
    h.volumeStatus.mockResolvedValue({
      services: [
        { projectId: 'p1', service: 'api', projectName: 'Shop', status: 'anomalous', readyAt: null, silence: 'told', delayMinutes: 0, open: [{ kind: 'silent', since: '2026-12-22T01:00:00Z', lastAt: '2026-12-22T02:00:00Z' }] },
      ],
      hold: null,
      unreadableSince: null,
      lastPassAt: new Date().toISOString(),
      lastReceivingAt: new Date().toISOString(),
      retention: { days: 7, shorterThanHistory: true },
    });
    render(Page);
    await waitFor(() => expect(screen.getByText(/No logs since/)).toBeInTheDocument());
    // A watched service that stopped writing can still be taken off.
    expect(await screen.findByRole('checkbox', { name: /Watch api/ })).toBeInTheDocument();
    expect(screen.getByText(/Logs are kept 7 days/)).toBeInTheDocument();
  });
});
