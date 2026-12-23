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
  groups: vi.fn(),
}));
vi.mock('$lib/api/sigma', () => ({ sigmaAPI: { listExceptions: async () => ({ exceptions: [] }) } }));
vi.mock('$lib/api/detections', () => ({ detectionsAPI: { list: h.listDetections, groups: h.groups } }));
vi.mock('$lib/api/detectors', () => ({ detectorsAPI: h }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: h.getProjects } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn(), beforeNavigate: vi.fn() }));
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
    signIns: [{ name: 'VPN', query: 'q', userFields: ['u'], ipFields: ['i'], geoField: 'geo' }],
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
  h.groups.mockResolvedValue({ groups: [], total: 0 });
  h.testSummary.mockResolvedValue({
    ruleId: 'd1',
    countedFrom: new Date(Date.now() - 30 * 86_400_000).toISOString(),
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

const travelPreview = { logs: 0, signIns: 0, users: 0, alerts: [], truncated: false, unreadable: { noUser: 0, noPlace: 0 } };

describe('detector page', () => {
  it('puts a waiting address first, with the answers as buttons that say what they do', async () => {
    h.get.mockResolvedValue(detector('test'));
    render(Page);
    const waits = await screen.findByRole('region', { name: 'Waiting for a decision' });
    const glance = screen.getByRole('region', { name: 'At a glance' });
    expect(waits.compareDocumentPosition(glance) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(waits).getByRole('link', { name: 'Open incident' })).toHaveAttribute('href', '/dashboard/incidents/i1');
    await fireEvent.click(within(waits).getByRole('button', { name: 'VPN or proxy: 203.0.113.9' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('would not be seen by this detector');
    expect(h.decideAddress).not.toHaveBeenCalled();
    h.addresses.mockResolvedValue([]);
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Mark as VPN or proxy' }));
    await waitFor(() => expect(h.decideAddress).toHaveBeenCalledWith('org-1', 'd1', '203.0.113.9', 'vpn'));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Waiting for a decision' })).toBeNull());
  });

  it('shows three questions and the rest on request', async () => {
    h.get.mockResolvedValue(detector('test'));
    h.addresses.mockResolvedValue(
      Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, ip: `203.0.113.${i}`, status: 'pending', users: 1, incidentId: null, proposedAt: '2026-12-20T10:00:00Z' })),
    );
    render(Page);
    const waits = await screen.findByRole('region', { name: 'Waiting for a decision' });
    expect(within(waits).getAllByRole('group')).toHaveLength(3);
    await fireEvent.click(within(waits).getByRole('button', { name: 'Show all 5 that wait' }));
    expect(within(waits).getAllByRole('group')).toHaveLength(5);
  });

  it('asks before moving to Production, saying what it will do', async () => {
    h.get.mockResolvedValue(detector('test'));
    render(Page);
    expect(await screen.findByText(/Found 3 in 30 days, it would have opened 2 incidents/)).toHaveTextContent('In test: records what it finds, tells nobody.');
    await waitFor(() => expect(h.groups).toHaveBeenCalledWith(expect.objectContaining({ test: true, ruleIds: ['d1'], limit: 5 })));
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
    h.preview.mockResolvedValue(travelPreview);
    render(Page);
    await fireEvent.click(await screen.findByRole('button', { name: 'Start in Test' }));
    const panel = await screen.findByRole('dialog', { name: 'Settings of the detector' });
    const start = within(panel).getByRole('button', { name: 'Start in Test' });
    expect(start).toBeDisabled();
    expect(within(panel).getByRole('button', { name: 'Save settings' })).toBeDisabled();
    await fireEvent.click(within(panel).getByRole('button', { name: 'Try on the last 30 days' }));
    await waitFor(() => expect(start).not.toBeDisabled());
    await fireEvent.click(start);
    await fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Start in Test' }));
    await waitFor(() => expect(h.update).toHaveBeenCalledWith('org-1', 'd1', expect.objectContaining({ state: 'test', name: 'SSH travel' })));
  });

  it('shows its settings as text and changes them in a panel, together', async () => {
    h.get.mockResolvedValue(detector('production'));
    render(Page);
    const card = await screen.findByRole('region', { name: 'How it behaves' });
    expect(card).toHaveTextContent('VPN sign-ins in all projects.');
    expect(card).toHaveTextContent('Severity High, opens an incident.');
    expect(screen.queryByLabelText('Name of the detector')).toBeNull();
    await fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    const panel = await screen.findByRole('dialog', { name: 'Settings of the detector' });
    const save = within(panel).getByRole('button', { name: 'Save settings' });
    expect(save).toBeDisabled();
    await fireEvent.input(within(panel).getByLabelText('Name of the detector'), { target: { value: 'Travel' } });
    // The trial is of what it watches: a name needs none.
    await waitFor(() => expect(save).not.toBeDisabled());
    await fireEvent.input(within(panel).getByLabelText('Search that finds only successful sign-ins'), { target: { value: 'other' } });
    await waitFor(() => expect(save).toBeDisabled());
    await fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('Discard unsaved changes?');
  });

  it('lists what it found in production, and switches off from the menu only after asking', async () => {
    h.get.mockResolvedValue(detector('production'));
    render(Page);
    await waitFor(() => expect(h.groups).toHaveBeenCalledWith(expect.objectContaining({ test: false, ruleIds: ['d1'] })));
    expect(screen.getByText(/it acts on what it finds/)).toHaveTextContent('Opens security incidents');
    await fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: 'Back to Test' })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Switch off' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(h.update).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Switch off' }));
    await waitFor(() => expect(h.update).toHaveBeenCalledWith('org-1', 'd1', { state: 'off' }));
  });

  it('opens the answer about a journey, filled in, from the link of a detection', async () => {
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/detectors/d1?user=mario&a=it%2Fmilan&b=us%2Fnew+york#decisions');
    h.get.mockResolvedValue(detector('production'));
    render(Page);
    expect(await screen.findByLabelText('User')).toHaveValue('mario');
    expect(screen.getByLabelText('First country')).toHaveValue('IT');
    expect(screen.getByLabelText('Second city')).toHaveValue('new york');
    expect(screen.getByRole('button', { name: 'Known place' })).not.toBeDisabled();
  });

  it('is read only for members', async () => {
    as('member');
    h.get.mockResolvedValue(detector('production'));
    render(Page);
    expect(await screen.findByText('What is 203.0.113.9?')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'How it behaves' })).toHaveTextContent('VPN sign-ins in all projects.');
    for (const name of [/VPN or proxy/, /Not now/, 'Edit', 'Add exception', 'More actions', 'Save settings']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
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
    expect(screen.getByRole('region', { name: 'Watched services' })).toHaveTextContent('1 unusual');
    expect(screen.getByRole('region', { name: 'How it behaves' })).toHaveTextContent('1 service: api.');
    // A watched service that stopped writing can still be taken off.
    await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(await screen.findByRole('checkbox', { name: /Watch api/ })).toBeInTheDocument();
    expect(screen.getByText(/Logs are kept 7 days/)).toBeInTheDocument();
  });
});
