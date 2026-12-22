import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

const api = vi.hoisted(() => ({
  getReport: vi.fn(),
  exportCsv: vi.fn(),
  decide: vi.fn(),
  getProjects: vi.fn(),
}));

vi.mock('$lib/api/compliance', () => ({ complianceAPI: api }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: api.getProjects } }));

import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/svelte';
import { COMPLIANCE_DISCLAIMER } from '@logtide/shared';
import { page } from '$app/state';
import Page from './+page.svelte';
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
  api.getProjects.mockReset().mockResolvedValue({ projects: [] });
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ ...org });
});

afterEach(() => cleanup());

describe('compliance page', () => {
  it('always says it proves nothing about compliance, also before the data arrives', () => {
    api.getReport.mockReturnValue(new Promise(() => {}));
    render(Page);
    expect(screen.getByRole('note')).toHaveTextContent(COMPLIANCE_DISCLAIMER);
  });

  it('shows the evidence of a control and lets an admin confirm a proposal', async () => {
    render(Page);
    expect(await screen.findByText('Art. 21(2)(b)')).toBeTruthy();
    const row = screen.getByRole('button', { name: /^Art\. 21\(2\)\(b\)/ });
    expect(row).toHaveTextContent('1,200 detections');
    expect(row).toHaveTextContent('2 open incidents');
    expect(row).toHaveTextContent('1 proposed rule to confirm');
    expect(row).toHaveAttribute('aria-expanded', 'false');
    await fireEvent.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('2.0 h')).toBeTruthy();
    await fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Brute force in Art. 21(2)(b)' }), { key: 'Enter' });
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Confirm' }));
    await waitFor(() =>
      expect(api.decide).toHaveBeenCalledWith('org-1', 'nis2', [
        { ruleId: 'r1', control: 'Art. 21(2)(b)', status: 'confirmed' },
      ])
    );
  });

  it('adds a rule found by typing, only one that is not there yet', async () => {
    api.getReport.mockResolvedValue({
      ...report,
      rules: [...report.rules, { id: 'r2', title: 'Port scan' }, { id: 'r3', title: 'New user' }],
    });
    render(Page);
    await fireEvent.click(await screen.findByRole('button', { name: /^Art\. 21/ }));
    await fireEvent.click(screen.getByRole('button', { name: 'Add a rule to Art. 21(2)(b)' }));
    const search = await screen.findByRole('searchbox', { name: 'Search rules' });
    expect(screen.queryByRole('button', { name: 'Brute force' })).toBeNull();
    await fireEvent.input(search, { target: { value: 'port' } });
    expect(screen.queryByRole('button', { name: 'New user' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Port scan' }));
    await waitFor(() =>
      expect(api.decide).toHaveBeenCalledWith('org-1', 'nis2', [{ ruleId: 'r2', control: 'Art. 21(2)(b)', status: 'confirmed' }])
    );
  });

  it('says why a control with only proposed tags counts nothing', async () => {
    render(Page);
    expect(await screen.findByText(/Proposed tags are not counted/)).toBeInTheDocument();
  });

  it('covers 30 days by default, whatever the other pages show', async () => {
    scopeStore.set({ projectIds: [], range: { kind: 'preset', preset: '24h' } });
    render(Page);
    await screen.findByText('Art. 21(2)(b)');
    const { from, to } = api.getReport.mock.calls.at(-1)![0].window;
    expect(new Date(to).getTime() - new Date(from).getTime()).toBe(30 * 86_400_000);
  });

  it('says whose evidence it is, from when, and what was left out', async () => {
    render(Page);
    await screen.findByText('Art. 21(2)(b)');
    const who = screen.getByTestId('report-subject');
    expect(who).toHaveTextContent('Acme, all projects');
    expect(who).toHaveTextContent('Evidence from');
    expect(screen.getByText('False positives, not counted').nextElementSibling).toHaveTextContent('4');
  });

  it('says so when several projects are selected and all are shown', async () => {
    scopeStore.set({ projectIds: ['p1', 'p2'], range: { kind: 'preset', preset: '24h' } });
    (page as { url: URL }).url = new URL('http://localhost/dashboard/security/compliance?project=p1,p2');
    // Three, so that two of them are not the same as all.
    api.getProjects.mockResolvedValue({ projects: ['p1', 'p2', 'p3'].map((id) => ({ id, name: id })) });
    render(Page);
    await screen.findByText('Art. 21(2)(b)');
    expect(screen.getByTestId('report-subject')).toHaveTextContent('2 projects are selected: this report shows all of them');
  });

  it('labels each control with an id that is valid to refer to', async () => {
    const { container } = render(Page);
    await screen.findByText('Art. 21(2)(b)');
    const section = container.querySelector('section[aria-labelledby]')!;
    const id = section.getAttribute('aria-labelledby')!;
    expect(id).not.toMatch(/\s|\(|\)/);
    expect(container.querySelector(`#${id}`)).toHaveTextContent('Art. 21(2)(b)');
  });

  it('gives members no way to change tags', async () => {
    organizationStore.setCurrentOrganization({ ...org, role: 'member' as never });
    render(Page);
    await screen.findByText('Art. 21(2)(b)');
    expect(screen.queryByRole('button', { name: /^Confirm|Actions for|Add a rule/ })).toBeNull();
  });
});
