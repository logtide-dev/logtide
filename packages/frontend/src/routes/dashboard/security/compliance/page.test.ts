import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));

const api = vi.hoisted(() => ({
  getReport: vi.fn(),
  exportCsv: vi.fn(),
  decide: vi.fn(),
  getProjects: vi.fn(),
  listRules: vi.fn(),
  goto: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: api.goto }));
vi.mock('$lib/api/sigma', () => ({ sigmaAPI: { listRules: api.listRules } }));

vi.mock('$lib/api/compliance', () => ({ complianceAPI: api }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: api.getProjects } }));

import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/svelte';
import { COMPLIANCE_DISCLAIMER } from '@logtide/shared';
import { page } from '$app/state';
import Page from './+page.svelte';
import { authStore } from '$lib/stores/auth';
import { organizationStore } from '$lib/stores/organization';
import { scopeStore } from '$lib/stores/scope';
import { displayPreferences } from '$lib/stores/display-preferences';

const org = {
  id: 'org-1',
  name: 'Acme',
  slug: 'acme',
  ownerId: 'u1',
  role: 'owner' as const,
  retentionDays: 90,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

const report = {
  framework: 'nis2',
  name: 'NIS2',
  disclaimer: COMPLIANCE_DISCLAIMER,
  controls: [
    {
      id: 'Art. 21(2)(b)',
      description: 'Notice security incidents and handle them',
      rules: [{ ruleId: 'r1', title: 'Brute force', state: 'production', status: 'proposed', origin: 'technique' }],
      detections: 1200,
      incidentsOpen: 2,
      incidentsClosed: 1,
      incidentsFalsePositive: 4,
      meanSecondsToClose: 7200,
    },
  ],
  rules: [{ id: 'r1', title: 'Brute force' }],
  from: '2026-11-22T00:00:00.000Z',
  to: '2026-12-22T00:00:00.000Z',
  evidenceFrom: '2026-11-22T00:00:00.000Z',
  organizationName: 'Acme',
  projectName: null,
  logRetentionDays: 90,
  auditRetentionDays: null,
};

beforeEach(() => {
  localStorage.clear();
  scopeStore.reset();
  displayPreferences.set({ hour12: false, timeZone: 'UTC' });
  (page as { url: URL }).url = new URL('http://localhost/dashboard/security/compliance');
  api.getReport.mockReset().mockResolvedValue(report);
  api.decide.mockReset().mockResolvedValue(undefined);
  api.goto.mockReset();
  api.listRules.mockReset().mockResolvedValue({ rules: [], total: 0, page: 1, pageSize: 100 });
  api.getProjects.mockReset().mockResolvedValue({ projects: [] });
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ ...org });
});

afterEach(() => cleanup());

const confirmed = {
  ...report,
  controls: [
    {
      ...report.controls[0],
      rules: [
        { ruleId: 'r1', title: 'Brute force', state: 'production', status: 'confirmed', origin: 'pack' },
        { ruleId: 'r2', title: 'Port scan', state: 'test', status: 'confirmed', origin: 'manual' },
      ],
    },
    {
      id: 'Art. 21(2)(e)',
      description: 'Notice attempts to exploit weaknesses of systems',
      rules: [],
      detections: 0,
      incidentsOpen: 0,
      incidentsClosed: 0,
      incidentsFalsePositive: 0,
      meanSecondsToClose: null,
    },
  ],
  rules: [{ id: 'r1', title: 'Brute force' }, { id: 'r2', title: 'Port scan' }, { id: 'r3', title: 'New user' }],
};

const article = async (name = 'Art. 21(2)(b)') => screen.findByRole('region', { name });
const edit = async () => {
  await fireEvent.click(await screen.findByRole('button', { name: 'Edit rules for Art. 21(2)(b)' }));
  return screen.findByRole('dialog', { name: 'Rules for Art. 21(2)(b)' });
};

describe('compliance page', () => {
  it('always says it proves nothing about compliance, also before the data arrives', () => {
    api.getReport.mockReturnValue(new Promise(() => {}));
    render(Page);
    expect(screen.getByRole('note')).toHaveTextContent(COMPLIANCE_DISCLAIMER);
    // In the part that is printed.
    expect(screen.getByRole('note').closest('#compliance-report')).not.toBeNull();
  });

  it('reads as a report: every article open, with what was found and what is missing', async () => {
    api.getReport.mockResolvedValue(confirmed);
    render(Page);
    const first = await article();
    expect(screen.getByRole('heading', { level: 2, name: 'NIS2, evidence from detection rules' })).toBeInTheDocument();
    expect(screen.getByTestId('report-summary')).toHaveTextContent(
      '2 articles, 2 rules help with them, 1,200 detections and 3 incidents in 30 days.'
    );
    expect(within(first).getByTestId('evidence-state')).toHaveTextContent('Partly');
    expect(first).toHaveTextContent('have a way to handle security incidents');
    expect(within(first).getByText('Detections').nextElementSibling).toHaveTextContent('1,200');
    expect(within(first).getByText('Mean time to close').nextElementSibling).toHaveTextContent('2.0 h');
    expect(first).toHaveTextContent('4 more incidents were marked false positives and are not counted');
    expect(first).toHaveTextContent('2 incidents are still open');
    expect(within(first).getByRole('link', { name: 'Open rules in test' })).toHaveAttribute('href', '/dashboard/security/rules?state=test');
    const second = await article('Art. 21(2)(e)');
    expect(within(second).getByTestId('evidence-state')).toHaveTextContent('No evidence yet');
    expect(second).toHaveTextContent('No rule helps with this yet');
  });

  it('marks a rule that cannot match your logs', async () => {
    api.getReport.mockResolvedValue(confirmed);
    api.listRules.mockResolvedValue({
      rules: [{ id: 'r1', supported: true, readiness: { state: 'no_logs' }, hits7d: 0, testHits7d: 0, lastFiredAt: null }],
      total: 1,
    });
    render(Page);
    const first = await article();
    expect(first).toHaveTextContent('1 rule cannot match: no service is known to send the logs it reads');
    expect(first).toHaveTextContent('Cannot match: no such logs');
  });

  it('still shows the report, and says so, when that check fails', async () => {
    api.listRules.mockRejectedValue(new Error('no'));
    render(Page);
    await article();
    expect(screen.getByText(/could not check whether the rules can match/)).toBeInTheDocument();
  });

  it('prints with one button and exports from the menu', async () => {
    const print = vi.fn();
    vi.stubGlobal('print', print);
    render(Page);
    await article();
    await fireEvent.click(screen.getByRole('button', { name: 'Print or save as PDF' }));
    expect(print).toHaveBeenCalledOnce();
    await fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: 'Export as CSV' })).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('remembers the standard and puts it in the address, next to what is there', async () => {
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/compliance?project=p1');
    api.getProjects.mockResolvedValue({ projects: [{ id: 'p1', name: 'Web' }, { id: 'p2', name: 'Api' }] });
    const { unmount } = render(Page);
    await article();
    await fireEvent.click(screen.getByRole('radio', { name: /^GDPR/ }));
    await waitFor(() => expect(api.getReport.mock.calls.at(-1)![0].framework).toBe('gdpr'));
    expect(String(api.goto.mock.calls.at(-1)![0])).toBe('http://localhost/dashboard/security/compliance?project=p1&standard=gdpr');
    unmount();
    render(Page);
    await waitFor(() => expect(screen.getByRole('radio', { name: /^GDPR/ })).toBeChecked());
  });

  it('opens the standard of the address before the remembered one', async () => {
    localStorage.setItem('logtide:compliance-standard', 'gdpr');
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/compliance?standard=soc2');
    render(Page);
    await article();
    expect(api.getReport.mock.calls.map((c) => c[0].framework)).toEqual(['soc2']);
  });

  it('lets an admin confirm a suggestion, which is not counted before', async () => {
    render(Page);
    expect(await article()).toHaveTextContent('1 suggested rule waits for an owner or admin to confirm');
    const dialog = await edit();
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm Brute force' }));
    await waitFor(() =>
      expect(api.decide).toHaveBeenCalledWith('org-1', 'nis2', [{ ruleId: 'r1', control: 'Art. 21(2)(b)', status: 'confirmed' }])
    );
  });

  it('confirms every suggestion of the standard from the menu', async () => {
    render(Page);
    await article();
    await fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Confirm 1 suggestion in all articles' }));
    await waitFor(() => expect(api.decide).toHaveBeenCalledOnce());
  });

  it('removes a rule, and adds one found by typing that is not there yet', async () => {
    api.getReport.mockResolvedValue(confirmed);
    render(Page);
    const dialog = await edit();
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Remove Port scan' }));
    await waitFor(() =>
      expect(api.decide).toHaveBeenCalledWith('org-1', 'nis2', [{ ruleId: 'r2', control: 'Art. 21(2)(b)', status: 'dismissed' }])
    );
    const search = within(dialog).getByRole('searchbox', { name: 'Search rules to add' });
    await fireEvent.input(search, { target: { value: 'port' } });
    expect(within(dialog).queryByRole('button', { name: 'Add Port scan' })).toBeNull();
    await fireEvent.input(search, { target: { value: 'new' } });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Add New user' })).toBeEnabled());
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Add New user' }));
    await waitFor(() =>
      expect(api.decide).toHaveBeenLastCalledWith('org-1', 'nis2', [{ ruleId: 'r3', control: 'Art. 21(2)(b)', status: 'confirmed' }])
    );
  });

  it('gives members no way to change tags, only to see them', async () => {
    organizationStore.setCurrentOrganization({ ...org, role: 'member' as never });
    render(Page);
    await article();
    expect(screen.queryByRole('button', { name: /^(Confirm|Edit|Add|Review)/ })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'See tags for Art. 21(2)(b)' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Brute force');
    expect(within(dialog).queryByRole('button', { name: /^(Confirm|Remove|Add)/ })).toBeNull();
  });

  it('covers 30 days by default, whatever the other pages show', async () => {
    scopeStore.set({ projectIds: [], range: { kind: 'preset', preset: '24h' } });
    render(Page);
    await article();
    const { from, to } = api.getReport.mock.calls.at(-1)![0].window;
    expect(new Date(to).getTime() - new Date(from).getTime()).toBe(30 * 86_400_000);
  });

  it('says whose evidence it is, from when, and who made it', async () => {
    authStore.setAuth({ id: 'u1', email: 'a@example.com', name: 'Ada' }, 'token');
    render(Page);
    await article();
    const who = screen.getByTestId('report-subject');
    expect(who).toHaveTextContent('Acme');
    expect(who).toHaveTextContent('All projects');
    expect(who).toHaveTextContent('Nov 22, 2026 to Dec 22, 2026');
    expect(who).toHaveTextContent('Dec 22, 2026, 00:00 UTC, by Ada');
  });

  it('says so when several projects are selected and all are shown', async () => {
    scopeStore.set({ projectIds: ['p1', 'p2'], range: { kind: 'preset', preset: '24h' } });
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/compliance?project=p1,p2');
    // Three, so that two of them are not the same as all.
    api.getProjects.mockResolvedValue({ projects: ['p1', 'p2', 'p3'].map((id) => ({ id, name: id })) });
    render(Page);
    await article();
    expect(screen.getByText(/2 projects are selected: this report shows all of them/)).toBeInTheDocument();
  });

  it('jumps to each article from the list at the side', async () => {
    api.getReport.mockResolvedValue(confirmed);
    const { container } = render(Page);
    await article();
    const links = [...container.querySelectorAll('nav[aria-label="In this report"] a')];
    expect(links.map((a) => a.textContent?.trim())).toEqual(['Art. 21(2)(b), Partly', 'Art. 21(2)(e), No evidence yet']);
    for (const link of links) expect(container.querySelector(link.getAttribute('href')!)?.tagName).toBe('H3');
  });
});
