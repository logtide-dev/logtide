import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  get: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  addComment: vi.fn(),
  getMembers: vi.fn(),
  getAlertRule: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  ofIncident: vi.fn(),
  merge: vi.fn(),
  createIncident: vi.fn(),
  list: vi.fn(),
  proposals: vi.fn(),
  estimate: vi.fn(),
  markFalsePositive: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: h.goto }));
vi.mock('$lib/api/incidents', () => ({
  incidentsAPI: { get: h.get, update: h.update, remove: h.remove, addComment: h.addComment, list: h.list },
}));
vi.mock('$lib/api/detections', async (original) => ({
  ...(await original<typeof import('$lib/api/detections')>()),
  detectionsAPI: {
    ofIncident: h.ofIncident,
    merge: h.merge,
    createIncident: h.createIncident,
    proposals: h.proposals,
    estimate: h.estimate,
    markFalsePositive: h.markFalsePositive,
  },
}));
vi.mock('$lib/api/alerts', () => ({ alertsAPI: { getAlertRule: h.getAlertRule } }));
vi.mock('$lib/api/organizations', () => ({
  organizationsAPI: { getOrganizationMembers: h.getMembers },
}));
vi.mock('$lib/api/stream-tickets', () => ({ requestStreamTicket: vi.fn().mockResolvedValue('t') }));
vi.mock('$lib/api/siem', () => ({ getDashboardStats: vi.fn() }));
vi.mock('$lib/utils/siem', () => ({ exportIncidentToPdf: vi.fn() }));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: h.success, warning: vi.fn(), error: h.error, info: vi.fn() },
}));

import Page from './+page.svelte';
import { page } from '$app/state';
import { authStore } from '$lib/stores/auth';
import { organizationStore } from '$lib/stores/organization';
import { siemStore } from '$lib/stores/siem';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  close() {}
  emit(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

const org = {
  id: 'org-1',
  name: 'Acme',
  slug: 'acme',
  ownerId: 'user-1',
  role: 'owner' as const,
  retentionDays: 90,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

const inc = (extra: Record<string, unknown> = {}) => ({
  id: 'i1',
  organizationId: 'org-1',
  title: 'Brute force on auth',
  description: null,
  severity: 'high',
  status: 'open',
  source: 'sigma',
  projectId: 'p1',
  project: { id: 'p1', name: 'Web' },
  assigneeId: 'u1',
  assignee: null,
  traceId: null,
  mitreTactics: null,
  mitreTechniques: null,
  affectedServices: ['auth'],
  ipReputation: null,
  geoData: null,
  monitorId: null,
  alertRuleId: null,
  sourceRef: null,
  createdAt: '2026-10-22T10:00:00.000Z',
  updatedAt: '2026-10-22T10:00:00.000Z',
  lastEventAt: '2026-10-22T10:30:00.000Z',
  resolvedAt: null,
  ...extra,
});

const detail = (incExtra: Record<string, unknown> = {}) => ({
  incident: inc(incExtra),
  detections: [],
  comments: [],
  history: [],
  sourceEvents: [],
});

const REASON = 'Its detections name a person. Owners and admins can see them.';

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
  FakeEventSource.instances = [];
  Object.values(h).forEach((m) => m.mockReset());
  h.get.mockResolvedValue(detail());
  h.ofIncident.mockResolvedValue({ detections: [], total: 0 });
  h.getMembers.mockResolvedValue({
    members: [{ id: 'm1', user: { id: 'u1', name: 'Ada Lovelace', email: 'ada@example.com' } }],
  });
  (page as { params: Record<string, string> }).params = { id: 'i1' };
  (page as { url: URL }).url = new URL('http://localhost/dashboard/incidents/i1');
  siemStore.clear();
  authStore.setAuth({ id: 'user-1', email: 'a@b.c', name: 'Test User' }, 'token-1');
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ ...org });
});

afterEach(() => {
  siemStore.stopRealtimeUpdates();
  vi.unstubAllGlobals();
});

async function pick(name: string) {
  await fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
  await fireEvent.click(await screen.findByRole('menuitem', { name }));
}

async function renderPage() {
  const view = render(Page);
  await screen.findByRole('heading', { name: 'Brute force on auth' });
  return view;
}

describe('incident detail page', () => {
  it('renders header with severity, Acknowledged status and source badges', async () => {
    h.get.mockResolvedValue(detail({ status: 'investigating' }));
    await renderPage();
    expect(screen.getByText('High')).toBeTruthy();
    expect(screen.getAllByText('Acknowledged').length).toBeGreaterThan(0);
    expect(screen.getByText('Security')).toBeTruthy();
  });

  it('breadcrumbs are Incidents > <title>', async () => {
    await renderPage();
    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(nav.textContent).toContain('Incidents');
    expect(nav.textContent).toContain('Brute force on auth');
    expect(screen.getByRole('link', { name: 'Incidents' }).getAttribute('href')).toBe('/dashboard/incidents');
  });

  it('tells a member why the detections are not there, and how many there are', async () => {
    organizationStore.setCurrentOrganization({ ...org, role: 'member' });
    const { detections, ...rest } = detail({ detectionCount: 20 });
    h.get.mockResolvedValue({ ...rest, detections, detectionsWithheld: { reason: REASON, count: 20 } });
    render(Page);
    expect(await screen.findByText(REASON)).toBeInTheDocument();
    expect(screen.getByText(/20 detections so far/)).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Detections/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/No detections are left|has no detections/)).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(h.ofIncident).not.toHaveBeenCalled();
  });

  it('names the account of a risk score to those the API told, with a link to it', async () => {
    const history = [{ id: 'h1', action: 'created', metadata: { reason: 'risk_score', entityType: 'user', riskCrossed: true }, createdAt: '2026-10-22T10:00:00.000Z' }];
    h.get.mockResolvedValue({ ...detail(), history });
    organizationStore.setCurrentOrganization({ ...org, role: 'member' });
    await renderPage();
    expect(await screen.findByText(/Ask an owner or admin/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'See what made the score' })).toBeNull();
    cleanup();

    const path = '/dashboard/security/entities/detail?type=user&value=mario';
    h.get.mockResolvedValue({ ...detail({ riskAccount: { name: 'mario', path } }), history });
    organizationStore.setCurrentOrganization({ ...org });
    await renderPage();
    const note = (await screen.findByText('mario')).closest('p')!;
    expect(note.className).toContain('print:hidden');
    expect(within(note).getByRole('link', { name: 'See what made the score' }).getAttribute('href')).toBe(path);
  });

  it('Acknowledge calls update with investigating and updates the badge without the page skeleton', async () => {
    h.update.mockResolvedValue(inc({ status: 'investigating', updatedAt: '2026-10-22T11:00:00.000Z' }));
    await renderPage();
    h.get.mockResolvedValue(detail({ status: 'investigating', updatedAt: '2026-10-22T11:00:00.000Z' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }));
    expect(h.update).toHaveBeenCalledWith('i1', 'org-1', { status: 'investigating' });
    await waitFor(() => expect(screen.getAllByText('Acknowledged').length).toBeGreaterThan(0));
    expect(screen.queryByLabelText('Loading incident')).toBeNull();
    await waitFor(() => expect(h.get.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('unassign sends assigneeId null', async () => {
    h.update.mockResolvedValue(inc({ assigneeId: null, updatedAt: '2026-10-22T11:00:00.000Z' }));
    await renderPage();
    await fireEvent.keyDown(screen.getByRole('button', { name: /Assignee:/ }), { key: 'Enter' });
    await waitFor(() => expect(screen.getAllByRole('menuitem').length).toBeGreaterThan(0));
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Unassigned' }));
    await waitFor(() => expect(h.update).toHaveBeenCalledWith('i1', 'org-1', { assigneeId: null }));
  });

  it('an SSE incident_updated for this id merges into the page and a burst of detections reloads once, silently', async () => {
    await renderPage();
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    expect(FakeEventSource.instances[0].url).toContain('incidentId=i1');
    FakeEventSource.instances[0].emit({ type: 'connected', timestamp: 'x' });

    FakeEventSource.instances[0].emit({
      type: 'incident_updated',
      data: inc({ title: 'Renamed by someone', updatedAt: '2026-10-22T12:00:00.000Z' }),
    });
    await screen.findByRole('heading', { name: 'Renamed by someone' });

    const before = h.get.mock.calls.length;
    for (let i = 0; i < 3; i++) FakeEventSource.instances[0].emit({ type: 'detection_created', data: {} });
    await waitFor(() => expect(h.get.mock.calls.length).toBeGreaterThan(before), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 1200));
    expect(h.get.mock.calls.length).toBe(before + 1);
    expect(screen.queryByLabelText('Loading incident')).toBeNull();
  });

  it('404 renders EmptyState Incident not found with a Back to incidents link', async () => {
    h.get.mockRejectedValue(Object.assign(new Error('Incident not found'), { status: 404 }));
    render(Page);
    expect(await screen.findByText('Incident not found')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to incidents' }).getAttribute('href')).toBe('/dashboard/incidents');
  });

  it('publish navigates to the W12 status-page URL', async () => {
    h.get.mockResolvedValue(detail({ source: 'monitor', monitorId: 'mon-1', severity: 'high', projectId: 'p1' }));
    await renderPage();
    await pick('Publish to status page');
    const url = new URL(h.goto.mock.calls.at(-1)![0] as string, 'http://x');
    expect(url.pathname).toBe('/dashboard/uptime');
    expect(url.searchParams.get('tab')).toBe('status-updates');
    expect(url.searchParams.get('create')).toBe('1');
    expect(url.searchParams.get('severity')).toBe('major');
    expect(url.searchParams.get('monitorIds')).toBe('mon-1');
    expect(url.searchParams.get('sourceIncidentId')).toBe('i1');
  });

  it('delete after confirm navigates to /dashboard/incidents', async () => {
    h.remove.mockResolvedValue(undefined);
    await renderPage();
    await fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
    await waitFor(() => expect(screen.getByRole('menuitem', { name: /Delete incident/ })).toBeTruthy());
    await fireEvent.click(screen.getByRole('menuitem', { name: /Delete incident/ }));
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy());
    expect(h.remove).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(h.remove).toHaveBeenCalledWith('i1', 'org-1'));
    await waitFor(() => expect(h.goto).toHaveBeenCalledWith('/dashboard/incidents'));
  });
});

describe('incident detail refresh control', () => {
  beforeEach(() => localStorage.clear());

  it('the button reloads the incident and the menu says the page is live', async () => {
    await renderPage();
    h.get.mockClear();
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(h.get).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('refresh-interval')).toBeNull();
    await fireEvent.keyDown(screen.getByRole('button', { name: 'Auto-refresh options' }), { key: 'Enter' });
    expect(await screen.findByTestId('refresh-note')).toHaveTextContent('This page updates live');
  });
});

const detection = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  time: '2026-10-22T10:00:00.000Z',
  organizationId: 'org-1',
  projectId: 'p1',
  sigmaRuleId: 'rule-7',
  sourceKind: 'sigma',
  ruleId: 'rule-7',
  logId: `log-${id}`,
  severity: 'high',
  ruleTitle: 'Failed logins',
  ruleDescription: null,
  mitreTactics: null,
  mitreTechniques: null,
  service: 'auth',
  logLevel: 'error',
  logMessage: `bad password ${id}`,
  traceId: null,
  matchedFields: null,
  incidentId: 'i1',
  category: 'security',
  ...extra,
});

const withDetections = (incExtra: Record<string, unknown> = {}, total = 120) => ({
  ...detail({ detectionCount: total, ...incExtra }),
  detectionSummary: {
    total,
    rules: [{ ruleId: 'rule-7', sourceKind: 'sigma', title: 'Failed logins', severity: 'high', count: total, lastTime: '2026-10-22T10:00:00.000Z', deleted: false, author: '<i>Florian</i>' }],
    services: [{ name: 'auth', count: total }],
    entities: [{ type: 'ip', value: '81.2.69.160', count: total }],
  },
});

describe('incident detections, links and editing', () => {
  beforeEach(() => {
    h.get.mockResolvedValue(withDetections());
    h.ofIncident.mockResolvedValue({ detections: [detection('d1')], total: 120 });
  });

  it('states the true total, lists a page with links, and counts by rule', async () => {
    await renderPage();
    expect(screen.getByRole('tab', { name: 'Detections (120)' })).toBeTruthy();
    expect(await screen.findByText('bad password d1')).toBeTruthy();
    expect(screen.getByText('"Failed logins" fired 120 times on auth.')).toBeTruthy();
    expect(screen.getByText(/119\s+older detections are/)).toBeTruthy();
    expect(h.ofIncident.mock.calls[0][1]).toMatchObject({ organizationId: 'org-1', limit: 50, offset: 0 });
    expect(screen.getByRole('link', { name: /81\.2\.69\.160/ }).getAttribute('href')).toBe(
      '/dashboard/security/detections?entityType=ip&entity=81.2.69.160'
    );
    expect(screen.getByText('Rule by <i>Florian</i>')).toBeTruthy();
    await fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
    expect((await screen.findByRole('menuitem', { name: 'Show logs' })).getAttribute('href')).toContain('/dashboard/logs?');
    await fireEvent.click(screen.getByRole('button', { name: 'Failed logins' }));
    await waitFor(() => expect(h.ofIncident.mock.calls.at(-1)![1]).toMatchObject({ ruleId: 'rule-7' }));
  });

  it('joins detections, activity and comments in one timeline, which can be narrowed', async () => {
    const at = (m: number) => `2026-10-22T10:0${m}:00.000Z`;
    h.get.mockResolvedValue({
      ...withDetections({}, 3),
      comments: [{ id: 'c1', userId: 'u1', comment: 'blocked it', createdAt: at(5) }],
      history: [{ id: 'h1', action: 'created', createdAt: at(0), metadata: null }],
    });
    h.ofIncident.mockImplementation(async (_: string, q: { offset: number }) =>
      q.offset === 0
        ? { detections: [detection('d3', { time: at(6) }), detection('d2', { time: at(2) })], total: 3 }
        : { detections: [detection('d1', { time: at(1) })], total: 3 }
    );
    await renderPage();
    await screen.findByText('bad password d3');
    const timeline = screen.getByRole('region', { name: 'Incident timeline' });
    const order = () => ['d3', 'blocked it', 'd2', 'Incident created'].map((t) => timeline.textContent!.indexOf(t));
    expect(order()).toEqual([...order()].sort((a, b) => a - b));
    expect(order()).not.toContain(-1);

    await fireEvent.click(screen.getByRole('button', { name: 'Show older ones' }));
    await waitFor(() => expect(h.ofIncident.mock.calls.at(-1)![1]).toMatchObject({ offset: 2, to: '2026-10-22T10:06:00.001Z' }));
    await screen.findByText(/2 times in 1 minute/);
    expect(screen.queryByRole('button', { name: 'Show older ones' })).toBeNull();

    // A comment being written is not lost by looking at the detections.
    await fireEvent.input(screen.getByLabelText('Add a comment'), { target: { value: 'half a thought' } });
    await fireEvent.click(screen.getByRole('tab', { name: 'Detections (3)' }));
    await waitFor(() => expect(screen.queryByText('blocked it')).toBeNull());
    await fireEvent.click(screen.getByRole('tab', { name: 'Comments (1)' }));
    expect(await screen.findByText('blocked it')).toBeTruthy();
    expect(screen.queryByText('bad password d3')).toBeNull();
    expect(screen.getByLabelText('Add a comment')).toHaveValue('half a thought');
  });

  it('does not repeat under the title the count an alert wrote, once the sentence has it', async () => {
    const description = '27 matching logs in the last 5 minutes (threshold 15)';
    h.get.mockResolvedValue({
      ...withDetections({ source: 'alert', description }),
      sourceEvents: [{ id: 's1', kind: 'alert_trigger', time: '2026-10-22T10:00:00.000Z', summary: null, detail: { logCount: 27, threshold: 15, timeWindow: 5 } }],
    });
    await renderPage();
    expect(screen.queryByText(description)).toBeNull();
  });

  it('does not repeat the list of rules grouping wrote, and keeps what somebody wrote', async () => {
    h.get.mockResolvedValue(withDetections({ description: 'Rule: Failed logins.' }));
    await renderPage();
    expect(screen.queryByText('Rule: Failed logins.')).toBeNull();
    cleanup();
    h.get.mockResolvedValue(withDetections({ description: 'Ada is on it' }));
    await renderPage();
    expect(screen.getByText('Ada is on it')).toBeTruthy();
  });

  it('does not change the list when detections arrive, until asked', async () => {
    await renderPage();
    await screen.findByText('bad password d1');
    await fireEvent.click(screen.getByRole('checkbox', { name: /Select detection/ }));
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    h.get.mockResolvedValue(withDetections({}, 121));
    FakeEventSource.instances[0].emit({ type: 'detection_created', data: {} });
    await screen.findByText('The detections of this incident changed', undefined, { timeout: 3000 });
    expect(h.ofIncident).toHaveBeenCalledTimes(1);
    await fireEvent.click(screen.getByRole('button', { name: 'Show latest' }));
    await waitFor(() => expect(h.ofIncident).toHaveBeenCalledTimes(2));
    expect(screen.getByText('1 detection selected')).toBeTruthy();
  });

  it('splits the selected detections into a new incident', async () => {
    h.createIncident.mockResolvedValue({ id: 'i2', title: 'The other one' });
    await renderPage();
    await screen.findByText('bad password d1');
    await fireEvent.click(screen.getByRole('checkbox', { name: /Select detection/ }));
    await fireEvent.click(screen.getByRole('button', { name: 'Move to new incident' }));
    await fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Create incident' }));
    await waitFor(() =>
      expect(h.createIncident).toHaveBeenCalledWith({ organizationId: 'org-1', detectionEventIds: ['d1'], move: true })
    );
    expect(await screen.findByRole('link', { name: 'The other one' })).toBeTruthy();
  });

  it('a merged incident points to the other one and offers no triage', async () => {
    h.get.mockResolvedValue(withDetections({ status: 'resolved', mergedIntoIncidentId: 'i0', previousIncidentId: 'i-old' }, 0));
    await renderPage();
    expect(screen.getByRole('link', { name: /holds it now/ }).getAttribute('href')).toBe('/dashboard/incidents/i0');
    expect(screen.getByRole('link', { name: 'Open the previous incident' }).getAttribute('href')).toBe('/dashboard/incidents/i-old');
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull();
  });

  it('edits the title and sends only what changed', async () => {
    h.update.mockResolvedValue(inc({ title: 'Brute force on auth', description: 'seen it' }));
    await renderPage();
    await fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
    await fireEvent.click(await screen.findByRole('menuitem', { name: /Edit incident/ }));
    await fireEvent.input(await screen.findByLabelText('Description'), { target: { value: 'seen it' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(h.update).toHaveBeenCalledWith('i1', 'org-1', { description: 'seen it' }));
  });

  it('proposes the merge when reopening is refused', async () => {
    h.get.mockResolvedValue(detail({ status: 'resolved' }));
    h.update.mockRejectedValue(
      Object.assign(new Error('key in use'), { code: 'key_in_use', body: { conflictingIncident: { id: 'i5', title: 'Newer' } } })
    );
    h.merge.mockResolvedValue({ incident: inc(), absorbedIncidentId: 'i5' });
    await renderPage();
    await fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('Newer');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Merge incidents' }));
    await waitFor(() => expect(h.merge).toHaveBeenCalledWith('i1', 'org-1', 'i5'));
  });
});

const proposal = {
  ruleId: 'rule-7',
  ruleTitle: 'Failed logins',
  count: 12,
  deleted: false,
  services: [{ name: 'auth', count: 12 }],
  entities: [{ type: 'ip', value: '81.2.69.160', count: 12 }],
  conditions: [
    { field: 'entity.ip', operator: 'in', values: ['81.2.69.160'] },
    { field: 'service', operator: 'in', values: ['auth'] },
  ],
  noProposal: null,
  estimate: { scanned: 40, excluded: 12, unknown: 0, truncated: false, days: 30 },
};

describe('false positive dialog', () => {
  beforeEach(() => {
    h.proposals.mockResolvedValue({ proposals: [proposal] });
    h.estimate.mockResolvedValue({ scanned: 40, excluded: 40, unknown: 0, truncated: false, days: 30 });
    h.markFalsePositive.mockResolvedValue({ incident: inc({ status: 'false_positive' }), exceptions: [{}] });
  });

  async function openDialog() {
    await renderPage();
    await pick('Mark as false positive');
    return screen.findByRole('dialog');
  }

  it('changes nothing until confirmed, then marks and creates the exceptions in one call', async () => {
    const dialog = await openDialog();
    expect(await within(dialog).findByText(/About 12 of 40 detections/)).toBeTruthy();
    expect(h.markFalsePositive).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Mark and add 1 exception' }));
    await waitFor(() =>
      expect(h.markFalsePositive).toHaveBeenCalledWith('i1', 'org-1', [
        { ruleId: 'rule-7', conditions: proposal.conditions, expiresAt: expect.any(String) },
      ])
    );
    const [[, , [sent]]] = h.markFalsePositive.mock.calls as [[string, string, { expiresAt: string }[]]];
    expect(Math.round((Date.parse(sent.expiresAt) - Date.now()) / 86_400_000)).toBe(30);
  });

  it('adds no exception by itself when only a host or a crowd is known', async () => {
    h.proposals.mockResolvedValue({ proposals: [{ ...proposal, conditions: [], noProposal: 'many', estimate: null }] });
    const dialog = await openDialog();
    expect(await within(dialog).findByText(/Too many addresses or users/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Mark and add exceptions' })).toBeDisabled();
  });

  it('counts again when a condition is removed', async () => {
    const dialog = await openDialog();
    await fireEvent.click(await within(dialog).findByRole('button', { name: 'Remove condition 2, Failed logins' }));
    expect(await within(dialog).findByText(/About 40 of 40.*the rule would be silent/, undefined, { timeout: 3000 })).toBeTruthy();
    expect(h.estimate).toHaveBeenCalledWith('org-1', 'rule-7', [proposal.conditions[0]]);
  });

  it('just marks without exceptions', async () => {
    const dialog = await openDialog();
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Just mark' }));
    await waitFor(() => expect(h.markFalsePositive).toHaveBeenCalledWith('i1', 'org-1', []));
  });

  it('says whom just marking silences, and then how many detections it silenced', async () => {
    h.get.mockResolvedValue({ ...detail(), mute: { entities: 6, rules: 1, until: null, silenced: 0 } });
    const dialog = await openDialog();
    expect(dialog.textContent).toMatch(/silences 1 rule for 24 hours, only for the 6\s+addresses, users and hosts already/);
    cleanup();
    h.get.mockResolvedValue({
      ...detail({ status: 'false_positive' }),
      mute: { entities: 6, rules: 1, until: new Date(Date.now() + 3_600_000).toISOString(), silenced: 1234 },
    });
    await renderPage();
    expect(await screen.findByText(/1,234\s+detections were silenced/)).toBeTruthy();
  });

  it('a member can only just mark', async () => {
    organizationStore.clear();
    organizationStore.setCurrentOrganization({ ...org, role: 'member' as never });
    const dialog = await openDialog();
    expect(within(dialog).queryByRole('button', { name: /add/i })).toBeNull();
    expect(h.proposals).not.toHaveBeenCalled();
    expect(within(dialog).getByRole('button', { name: 'Just mark' })).toBeTruthy();
  });

  it('a refused confirmation keeps the dialog and says why', async () => {
    h.markFalsePositive.mockRejectedValue(new Error('Exception limit reached'));
    const dialog = await openDialog();
    await fireEvent.click(await within(dialog).findByRole('button', { name: 'Mark and add 1 exception' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Exception limit reached');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('incident page, case fields', () => {
  it('shows the TLP label in the header and saves the case reference', async () => {
    h.get.mockResolvedValue({
      incident: inc({ tlp: 'RED' }),
      detections: [],
      comments: [],
      history: [],
      sourceEvents: [],
      metricAlert: null,
    });
    h.update.mockResolvedValue(inc({ tlp: 'RED', caseReference: 'T-42' }));
    render(Page);

    expect((await screen.findAllByText('TLP:RED')).length).toBeGreaterThan(0);
    const field = screen.getByLabelText('Case reference');
    await fireEvent.input(field, { target: { value: 'T-42' } });
    await fireEvent.submit(field.closest('form')!);
    await waitFor(() => expect(h.update).toHaveBeenCalledWith('i1', 'org-1', { caseReference: 'T-42' }));
  });
});
