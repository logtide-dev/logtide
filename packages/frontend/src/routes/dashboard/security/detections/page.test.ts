import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  groups: vi.fn(),
  list: vi.fn(),
  createIncident: vi.fn(),
  addToIncident: vi.fn(),
  source: vi.fn(),
  createException: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: h.goto }));
// The panel is in the address: the page must follow it, as the real one does.
vi.mock('$app/state', () => import('$lib/components/shell/__stubs__/reactive-page.svelte'));
vi.mock('$lib/api/detections', async (original) => ({
  ...(await original<typeof import('$lib/api/detections')>()),
  detectionsAPI: {
    groups: h.groups,
    list: h.list,
    createIncident: h.createIncident,
    addToIncident: h.addToIncident,
    source: h.source,
  },
}));
vi.mock('$lib/api/projects', () => ({
  projectsAPI: { getProjects: vi.fn().mockResolvedValue({ projects: [{ id: 'p1', name: 'Web' }] }) },
}));
vi.mock('$lib/api/sigma', () => ({
  sigmaAPI: { getRuleDetail: vi.fn().mockResolvedValue({ rule: { title: 'Nine' } }), listRules: vi.fn().mockResolvedValue({ rules: [], total: 0 }), createException: h.createException },
}));
vi.mock('$lib/api/stream-tickets', () => ({ requestStreamTicket: vi.fn().mockResolvedValue('t') }));
vi.mock('$lib/api/siem', () => ({
  getDashboardStats: vi.fn(),
  getIncident: vi.fn().mockResolvedValue({ incident: { title: 'Break-in on web-03' } }),
}));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: h.success, warning: vi.fn(), error: h.error, info: vi.fn() },
}));

import Page from './+page.svelte';
import { page } from '$app/state';
import { authStore } from '$lib/stores/auth';
import { organizationStore } from '$lib/stores/organization';
import { siemStore } from '$lib/stores/siem';
import { scopeStore } from '$lib/stores/scope';
import { shortcutsStore } from '$lib/stores/shortcuts';
import { DetectionApiError } from '$lib/api/detections';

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

const row = (extra: Record<string, unknown> = {}) => ({
  ruleId: 'r1',
  sourceKind: 'sigma',
  sigmaRuleId: 'r1',
  ruleTitle: '<img src=x onerror=alert(1)>',
  projectId: 'p1',
  service: 'api',
  severity: 'high',
  category: 'security',
  entity: { type: 'ip', value: '81.2.69.160' },
  incidentId: null,
  count: 700,
  from: '2026-12-22T10:00:00.000Z',
  to: '2026-12-22T10:05:00.000Z',
  latestDetectionId: 'd1',
  ...extra,
});

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
  FakeEventSource.instances = [];
  Object.values(h).forEach((m) => m.mockReset());
  h.goto.mockImplementation(async (to: string | URL) => {
    const next = new URL(String(to), 'http://localhost');
    if (next.pathname === '/dashboard/security/detections') (page as { url: URL }).url = next;
  });
  h.list.mockResolvedValue({ detections: [], total: 0 });
  h.groups.mockResolvedValue({ groups: [row()], total: 1 });
  h.source.mockResolvedValue({ kind: 'sigma', title: 'Nine' });
  (page as { url: URL }).url = new URL('http://localhost/dashboard/security/detections');
  siemStore.clear();
  scopeStore.reset();
  authStore.setAuth({ id: 'user-1', email: 'a@b.c', name: 'Test User' }, 'token-1');
  organizationStore.clear();
  organizationStore.setCurrentOrganization({
    id: 'org-1', name: 'Acme', slug: 'acme', ownerId: 'user-1', role: 'member', retentionDays: 90,
    createdAt: new Date(), updatedAt: new Date(),
  });
});

afterEach(() => {
  siemStore.stopRealtimeUpdates();
  vi.unstubAllGlobals();
});

async function renderPage() {
  const view = render(Page);
  await screen.findByRole('link', { name: '<img src=x onerror=alert(1)>' });
  return view;
}

async function selectFirst() {
  await fireEvent.click(screen.getByRole('checkbox', { name: 'Select row' }));
}

describe('detections page', () => {
  it('lists grouped rows with their count, text from rules never as markup', async () => {
    const { container } = await renderPage();
    expect(screen.getByText('700')).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
  });

  it('asks for the filters in the address', async () => {
    (page as { url: URL }).url = new URL(
      'http://localhost/dashboard/security/detections?ruleId=r9&severity=critical&incident=none&service=web&entityType=user&entity=bob'
    );
    await renderPage();
    expect(h.groups.mock.calls[0][0]).toMatchObject({
      organizationId: 'org-1', ruleIds: ['r9'], severity: ['critical'], withoutIncident: true,
      service: 'web', entityType: 'user', entityValue: 'bob', limit: 50, offset: 0,
    });
  });

  it('does not move when detections arrive, and keeps the selection when the analyst asks for them', async () => {
    await renderPage();
    await selectFirst();
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    FakeEventSource.instances[0].emit({ type: 'detection_created', data: {} });
    await screen.findByText('New detections have arrived');
    expect(h.groups).toHaveBeenCalledTimes(1);

    h.groups.mockResolvedValue({ groups: [row({ count: 702 })], total: 1 });
    await fireEvent.click(screen.getByRole('button', { name: 'Show them' }));
    expect(h.groups.mock.calls[0][0].to).toBeUndefined();
    await screen.findByText('702');
    expect(screen.getByText('1 row selected, 702 detections')).toBeTruthy();
    expect(screen.queryByText('New detections have arrived')).toBeNull();
  });

  it('creates an incident from the selected rows', async () => {
    h.createIncident.mockResolvedValue({ id: 'i9' });
    await renderPage();
    await selectFirst();
    await fireEvent.click(await screen.findByRole('button', { name: 'Create incident' }));
    const dialog = await screen.findByRole('dialog');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Create incident' }));
    await waitFor(() => expect(h.createIncident).toHaveBeenCalled());
    expect(h.createIncident.mock.calls[0][0]).toEqual({
      organizationId: 'org-1',
      detectionGroups: [
        {
          ruleId: 'r1', projectId: 'p1', service: 'api', severity: 'high',
          entity: { type: 'ip', value: '81.2.69.160' }, incidentId: null,
          from: '2026-12-22T10:00:00.000Z', to: '2026-12-22T10:05:00.000Z',
        },
      ],
    });
    await waitFor(() => expect(h.goto).toHaveBeenCalledWith('/dashboard/incidents/i9'));
  });

  it('asks before taking detections out of an open incident', async () => {
    h.createIncident
      .mockRejectedValueOnce(
        new DetectionApiError('in use', 409, 'already_in_incident', { incidents: [{ id: 'i1', title: 'Old one' }] })
      )
      .mockResolvedValue({ id: 'i9' });
    await renderPage();
    await selectFirst();
    await fireEvent.click(await screen.findByRole('button', { name: 'Create incident' }));
    await fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Create incident' }));
    const confirm = await screen.findByRole('alertdialog');
    expect(confirm.textContent).toContain('Old one');
    expect(h.createIncident).toHaveBeenCalledTimes(1);
    await fireEvent.click(within(confirm).getByRole('button', { name: 'Move detections' }));
    await waitFor(() => expect(h.createIncident).toHaveBeenCalledTimes(2));
    expect(h.createIncident.mock.calls[1][0]).toMatchObject({ move: true });
  });

  it('opens a row with its detections', async () => {
    h.list.mockResolvedValue({
      total: 1,
      detections: [
        {
          id: 'd1', time: '2026-12-22T10:05:00.000Z', organizationId: 'org-1', projectId: 'p1', sigmaRuleId: 'r1', ruleId: 'r1', sourceKind: 'sigma',
          logId: 'l1', severity: 'high', ruleTitle: 'Failed logins', ruleDescription: null, mitreTactics: null,
          mitreTechniques: null, service: 'api', logLevel: 'error', logMessage: '<b>bad password</b>', traceId: null,
          matchedFields: null, incidentId: null, category: 'security',
        },
      ],
    });
    await renderPage();
    await fireEvent.click(screen.getByRole('link', { name: '<img src=x onerror=alert(1)>' }));
    const sheet = await screen.findByRole('dialog');
    await within(sheet).findByText('<b>bad password</b>');
    expect(h.list.mock.calls[0][0]).toMatchObject({ like: 'd1', to: '2026-12-22T10:05:00.001Z' });
    expect(within(sheet).getByRole('link', { name: 'Open log' }).getAttribute('href')).toContain('logId=l1');
    expect((page as { url: URL }).url.searchParams.get('detection')).toBe('d1');
  });

  it('filters on the rules in test from the page, marked and with nothing to do about them', async () => {
    await renderPage();
    expect(screen.queryByRole('note')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'More filters' }));
    await fireEvent.click(await screen.findByRole('checkbox', { name: 'Rules in test' }));
    const target = h.goto.mock.calls.at(-1)![0] as URL;
    expect(target.searchParams.get('test')).toBe('true');
    expect(await screen.findByRole('button', { name: 'Remove filter Rules in test' })).toBeTruthy();
  });

  it('shows test detections apart', async () => {
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/detections?test=true');
    h.list.mockResolvedValue({ total: 0, detections: [] });
    await renderPage();
    expect(h.groups.mock.calls[0][0]).toMatchObject({ test: true });
    expect(screen.getByRole('note').textContent).toContain('not counted anywhere else');
    expect(screen.getAllByText('Test').length).toBeGreaterThan(0);
    expect(screen.queryByRole('checkbox', { name: 'Select row' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Incident' })).toBeNull();
    await fireEvent.click(screen.getByRole('link', { name: '<img src=x onerror=alert(1)>' }));
    const sheet = await screen.findByRole('dialog');
    await waitFor(() => expect(h.list.mock.calls[0][0]).toMatchObject({ test: true }));
    expect(within(sheet).queryByRole('button', { name: 'Create incident' })).toBeNull();
    expect(within(sheet).queryByRole('button', { name: 'Add to incident' })).toBeNull();
  });

  it('asks for the sources in the address', async () => {
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/detections?source=wazuh,detector');
    await renderPage();
    expect(h.groups.mock.calls[0][0]).toMatchObject({ sources: ['detector', 'wazuh'], test: false });
    await fireEvent.click(screen.getByRole('button', { name: 'More filters, 2 active' }));
    expect(await screen.findByRole('checkbox', { name: 'Other receivers' })).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: 'Wazuh' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Without incident' })).toBeTruthy();
  });

  it('names a detector or a Wazuh rule of the filter, and says deleted only when it is', async () => {
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/detections?ruleId=x1');
    h.source.mockResolvedValue({ kind: 'detector', title: 'Night volume' });
    const first = await renderPage();
    expect(await screen.findByRole('button', { name: /^Detector: Night volume/ })).toBeTruthy();
    expect(h.source).toHaveBeenCalledWith('org-1', 'x1');
    first.unmount();

    h.source.mockRejectedValue(new DetectionApiError('boom', 500));
    const second = await renderPage();
    expect(await screen.findByRole('button', { name: /^Rule: Name not available/ })).toBeTruthy();
    second.unmount();

    h.source.mockRejectedValue(new DetectionApiError('gone', 404));
    await renderPage();
    expect(await screen.findByRole('button', { name: /^Rule: Deleted rule/ })).toBeTruthy();
  });

  it('says when nothing matches, when it fails and when it is not allowed', async () => {
    h.groups.mockResolvedValue({ groups: [], total: 0 });
    const first = render(Page);
    expect(await screen.findByText('No detections in this period')).toBeTruthy();
    first.unmount();

    h.groups.mockRejectedValue(new DetectionApiError('boom', 500));
    const second = render(Page);
    expect(await screen.findByText('Could not load the detections')).toBeTruthy();
    second.unmount();

    h.groups.mockRejectedValue(new DetectionApiError('no', 403));
    render(Page);
    expect(await screen.findByText('You cannot see these detections')).toBeTruthy();
  });

  it('keeps every filter in the address, and takes them away one by one or all together', async () => {
    const all =
      'ruleId=r9&source=wazuh&severity=critical&category=security&service=web&entityType=user&entity=bob&incident=none';
    (page as { url: URL }).url = new URL(`http://localhost/dashboard/security/detections?${all}&project=p1`);
    await renderPage();
    const names = () => screen.getAllByRole('button', { name: /^Remove filter/ }).map((b) => b.textContent?.trim());
    await waitFor(() =>
      expect(names()).toEqual([
        'User: bob', 'Severity: Critical', 'Rule: Nine', 'Service: web', 'Source: Wazuh', 'Category: Security', 'Without incident',
      ])
    );
    await fireEvent.click(screen.getByRole('button', { name: 'Remove filter Service: web' }));
    expect((page as { url: URL }).url.searchParams.has('service')).toBe(false);
    expect((page as { url: URL }).url.searchParams.get('entity')).toBe('bob');
    await fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    // The scope is not a filter: it stays.
    expect([...(page as { url: URL }).url.searchParams.keys()].sort()).toEqual(['project', 'range']);
    expect(screen.queryByRole('group', { name: 'Active filters' })).toBeNull();
  });

  it('searches an address as an address and a name as a user, unless told otherwise', async () => {
    await renderPage();
    const search = screen.getByRole('searchbox', { name: 'Search by IP address, user or host' });
    const params = () => Object.fromEntries((page as { url: URL }).url.searchParams);
    await fireEvent.input(search, { target: { value: ' 203.0.113.9 ' } });
    await fireEvent.keyDown(search, { key: 'Enter' });
    expect(params()).toMatchObject({ entityType: 'ip', entity: '203.0.113.9' });
    await fireEvent.input(search, { target: { value: 'ada' } });
    await fireEvent.keyDown(search, { key: 'Enter' });
    expect(params()).toMatchObject({ entityType: 'user', entity: 'ada' });
  });
});

const event = (extra: Record<string, unknown> = {}) => ({
  id: 'd1', time: '2026-12-22T10:05:00.000Z', organizationId: 'org-1', projectId: 'p1', sigmaRuleId: 'r1', ruleId: 'r1', sourceKind: 'sigma',
  logId: 'l1', severity: 'high', ruleTitle: 'Failed logins', ruleDescription: 'Many wrong passwords', mitreTactics: ['credential_access'],
  mitreTechniques: ['T1110'], service: 'api', logLevel: 'error', logMessage: 'bad password from 81.2.69.160', traceId: null,
  matchedFields: { src_ip: '81.2.69.160' }, incidentId: null, category: 'security', ruleAuthor: 'Florian',
  entities: [{ type: 'ip', value: '81.2.69.160', isPublicIp: true }, { type: 'user', value: 'root', isPublicIp: false }],
  primaryEntity: { type: 'ip', value: '81.2.69.160' },
  ...extra,
});

describe('detections page, the side panel', () => {
  const real = Element.prototype.getClientRects;
  const openIn = () => (page as { url: URL }).url.searchParams.get('detection');
  const role = (r: 'owner' | 'member') =>
    organizationStore.setCurrentOrganization({
      id: 'org-1', name: 'Acme', slug: 'acme', ownerId: 'user-1', role: r, retentionDays: 90, createdAt: new Date(), updatedAt: new Date(),
    });

  beforeEach(() => {
    // jsdom lays nothing out: shortcuts look only at what is on screen.
    Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
    h.groups.mockResolvedValue({
      groups: [
        row({ ruleTitle: 'First', latestDetectionId: 'd1', count: 4 }),
        row({ ruleTitle: 'Second', latestDetectionId: 'd2', service: 'web', incidentId: 'i7' }),
      ],
      total: 2,
    });
    h.list.mockResolvedValue({ detections: [event()], total: 1 });
    shortcutsStore.install();
  });
  afterEach(() => {
    Element.prototype.getClientRects = real;
    shortcutsStore.uninstall();
  });

  async function openFirst() {
    render(Page);
    await fireEvent.click(await screen.findByRole('link', { name: 'First' }));
    const panel = await screen.findByRole('dialog');
    await within(panel).findByRole('region', { name: 'Logs' });
    return panel;
  }

  it('says what happened, to whom and why, with what matched marked', async () => {
    const panel = await openFirst();
    expect(panel.textContent?.replace(/\s+/g, ' ')).toContain('This rule matched 4 times on api, involving the address 81.2.69.160.');
    await waitFor(() => expect(panel.querySelector('mark')?.textContent).toBe('81.2.69.160'));
    expect(within(panel).getByText('Many wrong passwords')).toBeTruthy();
    expect(within(panel).getByText('Rule by Florian')).toBeTruthy();
    expect(within(panel).getByRole('link', { name: /User root/ }).getAttribute('href')).toBe('/dashboard/security/detections?entityType=user&entity=root');
    expect(within(panel).getByRole('link', { name: 'First' }).getAttribute('href')).toBe('/dashboard/security/rules/r1');
    expect(within(panel).getByRole('link', { name: 'Logs around it' }).getAttribute('href')).toContain('logId=l1');
    // Similar: the other row of the rule, not this one.
    const similar = await within(panel).findByRole('list', { name: 'Similar detections' });
    expect(within(similar).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/dashboard/security/detections?ruleId=r1&detection=d2']);
  });

  it('spaces its place in the list, gives one time when first and last are one, and names the incident', async () => {
    const one = '2026-12-22T10:00:00.000Z';
    h.groups.mockResolvedValue({ groups: [row({ ruleTitle: 'First', count: 4, incidentId: 'i7', from: one, to: one })], total: 1 });
    const panel = await openFirst();
    expect(panel.textContent?.replace(/\s+/g, ' ')).toContain('1 of 1 on this page');
    expect(panel.textContent).not.toContain(', first');
    expect(await within(panel).findByRole('link', { name: 'Break-in on web-03' })).toHaveAttribute('href', '/dashboard/incidents/i7');
  });

  it('moves with J and K without closing or loading the list again, and Escape goes back to the row', async () => {
    await openFirst();
    const reads = () => h.groups.mock.calls.filter(([q]) => q.limit === 50).length;
    expect(reads()).toBe(1);
    await fireEvent.keyDown(document.activeElement!, { key: 'j' });
    expect(openIn()).toBe('d2');
    expect(await screen.findByRole('heading', { name: 'Second' })).toBeTruthy();
    expect(h.goto.mock.calls.at(-1)![1]).toMatchObject({ replaceState: true });
    // The last one: J stays.
    await fireEvent.keyDown(document.activeElement!, { key: 'j' });
    expect(openIn()).toBe('d2');
    await fireEvent.keyDown(document.activeElement!, { key: 'k' });
    expect(openIn()).toBe('d1');
    await fireEvent.keyDown(document.activeElement!, { key: 'j' });
    await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(openIn()).toBeNull();
    await waitFor(() => expect(document.activeElement?.textContent).toContain('Second'));
    expect(reads()).toBe(1);
  });

  it('opens from its address, also when the list does not show it', async () => {
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/detections?detection=d9');
    h.list.mockImplementation(async (q: { offset: number }) => ({
      detections: [event({ id: q.offset ? 'd3' : 'd9', service: 'old', time: q.offset ? '2026-12-01T00:00:00.000Z' : '2026-12-02T00:00:00.000Z' })],
      total: 3,
    }));
    render(Page);
    expect(await screen.findByRole('heading', { name: 'Failed logins' })).toBeTruthy();
    expect(screen.getByRole('dialog').textContent).toContain('3 times');
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(h.list.mock.calls[0][0]).toMatchObject({ like: 'd9', limit: 1, offset: 0 });
    await waitFor(() =>
      expect(h.list.mock.calls.at(-1)![0]).toMatchObject({ like: 'd9', from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.001Z' })
    );
  });

  it('says when the detection of a link is gone, or cannot be read', async () => {
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/detections?detection=d9');
    h.list.mockResolvedValue({ detections: [], total: 0 });
    const first = render(Page);
    expect(await screen.findByText('This detection is no longer here')).toBeTruthy();
    first.unmount();
    h.list.mockRejectedValue(new Error('boom'));
    render(Page);
    expect(await screen.findByText('Could not load the detection')).toBeTruthy();
  });

  it('opens the full page, which knows the list it came from', async () => {
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/detections?severity=high');
    const panel = await openFirst();
    const link = within(panel).getByRole('link', { name: 'Open full page' });
    expect(link).toHaveAttribute('href', '/dashboard/security/detections/d1');
    link.addEventListener('click', (e) => e.preventDefault());
    await fireEvent.click(link);
    const trail = JSON.parse(sessionStorage.getItem('logtide:detection-trail')!);
    expect(trail).toMatchObject({ organizationId: 'org-1', test: false });
    expect(trail.back).toContain('severity=high');
    expect(trail.back).not.toContain('detection=');
    expect(trail.rows.map((r: { latestDetectionId: string }) => r.latestDetectionId)).toEqual(['d1', 'd2']);
  });

  it('creates an incident from the panel', async () => {
    h.createIncident.mockResolvedValue({ id: 'i9' });
    const panel = await openFirst();
    await fireEvent.click(within(panel).getByRole('button', { name: 'Create incident' }));
    const form = (await screen.findAllByRole('dialog')).at(-1)!;
    await fireEvent.click(within(form).getByRole('button', { name: 'Create incident' }));
    await waitFor(() => expect(h.createIncident.mock.calls[0][0].detectionGroups).toHaveLength(1));
    await waitFor(() => expect(h.goto).toHaveBeenCalledWith('/dashboard/incidents/i9'));
  });

  it('offers an exception to who can add one, filled in with who it was', async () => {
    role('owner');
    const panel = await openFirst();
    const button = within(panel).getByRole('button', { name: 'False positive: add exception' });
    await waitFor(() => expect(button).toBeEnabled());
    await fireEvent.click(button);
    const values = (await screen.findAllByRole('textbox', { name: /^Value \d/ })).map((i) => (i as HTMLInputElement).value);
    expect(values).toEqual(['api', '81.2.69.160', 'root']);
  });

  it('gives a member no exception, and the incident of a row that has one', async () => {
    role('member');
    const panel = await openFirst();
    expect(within(panel).queryByRole('button', { name: /exception/ })).toBeNull();
    await fireEvent.keyDown(document.activeElement!, { key: 'j' });
    expect((await within(panel).findByRole('link', { name: 'Open incident' })).getAttribute('href')).toBe('/dashboard/incidents/i7');
    expect(within(panel).getByRole('button', { name: 'Mark as false positive' })).toBeTruthy();
  });
});
