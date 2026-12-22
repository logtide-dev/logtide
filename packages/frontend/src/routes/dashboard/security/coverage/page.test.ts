import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

const api = vi.hoisted(() => ({
  setAttackScope: vi.fn(),
  getCoverage: vi.fn(),
  getNavigatorLayer: vi.fn(),
  getRecentDetections: vi.fn(),
  getProjects: vi.fn(),
  getSigmaHQForTechnique: vi.fn(),
  syncFromSigmaHQ: vi.fn(),
}));

vi.mock('$lib/api/siem', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/api/siem')>()),
  getCoverage: api.getCoverage,
  setAttackScope: api.setAttackScope,
  getNavigatorLayer: api.getNavigatorLayer,
  getRecentDetections: api.getRecentDetections,
  getSigmaHQForTechnique: api.getSigmaHQForTechnique,
}));
vi.mock('$lib/api/sigma', () => ({ sigmaAPI: { syncFromSigmaHQ: api.syncFromSigmaHQ } }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: api.getProjects } }));

import { render, screen, fireEvent, cleanup, within } from '@testing-library/svelte';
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

const technique = (id: string, name: string, over = {}) => ({
  id,
  name,
  tactics: ['initial-access'],
  platforms: ['Linux'],
  state: 'not_covered',
  reasons: [],
  ruleIds: [],
  ruleCount: 0,
  detections: 0,
  externalDetections: 0,
  subtechniques: [],
  ...over,
});

const coverage = {
  techniques: [
    technique('T1190', 'Exploit Public-Facing Application', { state: 'limited', reasons: ['no_logs'], ruleIds: ['r1'], ruleCount: 1 }),
    technique('T1133', 'External Remote Services', {
      subtechniques: [technique('T1133.001', 'Sub one', { state: 'covered', ruleCount: 1 })],
    }),
  ],
  summary: { covered: 0, limited: 1, available: 0, notCovered: 1, total: 2 },
  unknown: [],
  scope: { excludedPlatforms: [], includePreAttack: false },
  rules: [
    { id: 'r1', title: 'Web exploit', level: 'high', state: 'production', supported: true, readiness: 'no_logs', missing: [] },
  ],
  from: '2026-12-21T00:00:00.000Z',
  to: '2026-12-22T00:00:00.000Z',
};

const sigmahq = {
  release: 'r2026-12-01',
  importable: true,
  rules: [
    { path: 'rules/linux/a.yml', title: 'Shell probe', level: 'high', imported: false },
    { path: 'rules/linux/b.yml', title: 'Already mine', level: 'low', imported: true },
  ],
};

beforeEach(() => {
  localStorage.clear();
  scopeStore.reset();
  displayPreferences.set({ hour12: false, timeZone: 'UTC' });
  (page as { url: URL }).url = new URL('http://localhost/dashboard/security/coverage');
  api.getCoverage.mockReset().mockResolvedValue(coverage);
  api.getRecentDetections.mockReset().mockResolvedValue({ detections: [] });
  api.getProjects.mockReset().mockResolvedValue({ projects: [] });
  api.setAttackScope.mockReset().mockResolvedValue(undefined);
  api.getSigmaHQForTechnique.mockReset().mockResolvedValue(sigmahq);
  api.syncFromSigmaHQ.mockReset().mockResolvedValue({
    success: true, imported: 1, failed: 0, skipped: 0, unsupported: 0, errors: [], warnings: [], commitHash: 'r2026-12-01',
  });
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ ...org });
});

afterEach(() => cleanup());

describe('ATT&CK coverage page', () => {
  it('shows the total, what covered means, and cells named with their state', async () => {
    render(Page);
    expect(await screen.findByText('Covered 0 of 2 techniques in scope')).toBeTruthy();
    expect(screen.getByText(/not that you are protected/)).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'T1190 Exploit Public-Facing Application: limited, 1 rule, 0 detections' })
    ).toBeTruthy();
    expect(screen.getByText(/The MITRE Corporation/)).toBeTruthy();
  });

  it('opens sub-techniques from the keyboard button and moves with the arrows', async () => {
    render(Page);
    const toggle = await screen.findByRole('button', { name: 'Sub-techniques of External Remote Services' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: /T1133\.001 Sub one: covered/ })).toBeTruthy();

    const cells = screen.getAllByRole('button').filter((b) => b.hasAttribute('data-cell'));
    cells[0].focus();
    await fireEvent.keyDown(cells[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(cells[1]);
  });

  it('explains a limited technique and lists its rules', async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole('button', { name: /^T1190/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/a kind of log no service sends/)).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: 'Web exploit' }).getAttribute('href')).toBe(
      '/dashboard/security/rules/r1'
    );
    expect(api.getRecentDetections.mock.calls.at(-1)?.[0]).toMatchObject({
      organizationId: 'org-1',
      technique: 'T1190',
      from: coverage.from,
      to: coverage.to,
    });
  });

  it('lets an admin say which platforms the organization has', async () => {
    render(Page);
    await screen.findByText('Covered 0 of 2 techniques in scope');
    await fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Choose what counts' }));
    const dialog = await screen.findByRole('dialog');
    await fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Windows' }));
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(api.setAttackScope).toHaveBeenCalledWith('org-1', {
      excludedPlatforms: ['Windows'],
      includePreAttack: false,
    });
  });

  it('marks what an external source saw, and can show only that', async () => {
    api.getCoverage.mockResolvedValue({
      ...coverage,
      techniques: coverage.techniques.map((t) => ({ ...t, externalDetections: t.id === 'T1133' ? 3 : 0 })),
    });
    render(Page);
    const seen = await screen.findByRole('button', { name: /^T1133 External Remote Services.*3 seen from Wazuh/ });
    expect(within(seen).getByTestId('external-mark')).toHaveTextContent('External 3');
    expect(
      within(screen.getByRole('button', { name: /^T1190/ })).queryByTestId('external-mark')
    ).toBeNull();

    await fireEvent.click(screen.getByRole('button', { name: 'More filters' }));
    await fireEvent.click(await screen.findByRole('checkbox', { name: 'Seen by external sources' }));
    expect(screen.queryByRole('button', { name: /^T1190/ })).toBeNull();
    expect(screen.getByRole('button', { name: /^T1133 / })).toBeTruthy();

    await fireEvent.click(screen.getByRole('button', { name: 'List' }));
    const table = screen.getByRole('table');
    expect(within(table).queryByText(/T1190/)).toBeNull();
    expect(within(table).getByTestId('external-mark')).toHaveTextContent('External 3');
  });

  it('shows only what is covered, with the sub-techniques that are already unfolded', async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole('switch', { name: 'Only covered' }));
    expect(screen.queryByRole('button', { name: /^T1190/ })).toBeNull();
    expect(screen.getByRole('button', { name: /T1133\.001 Sub one: covered/ })).toBeTruthy();
    const toggle = screen.getByRole('button', { name: 'Sub-techniques of External Remote Services' });
    expect(toggle).toHaveTextContent('1 sub-technique');
    await fireEvent.click(toggle);
    expect(screen.queryByRole('button', { name: /T1133\.001/ })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Remove filter State: Covered' }));
    expect(screen.getByRole('switch', { name: 'Only covered' })).not.toBeChecked();
  });

  it('says that the matrix scrolls sideways', async () => {
    render(Page);
    expect(await screen.findByText(/scroll sideways to see them all/)).toBeTruthy();
  });

  it('has a table view with the same states', async () => {
    render(Page);
    await screen.findByText('Covered 0 of 2 techniques in scope');
    await fireEvent.click(screen.getByRole('button', { name: 'List' }));
    const table = screen.getByRole('table');
    expect(within(table).getByText('Limited')).toBeTruthy();
    expect(within(table).getByText('Not covered')).toBeTruthy();
  });

  async function openTechnique() {
    render(Page);
    await fireEvent.click((await screen.findAllByRole('button', { name: /Exploit Public-Facing Application/ }))[0]);
    return await screen.findByRole('region', { name: 'SigmaHQ rules' });
  }

  it('says how many SigmaHQ rules name a technique and imports them into Test', async () => {
    const section = await openTechnique();
    expect(api.getSigmaHQForTechnique).toHaveBeenCalledWith('org-1', 'T1190');
    await within(section).findByText(/2 SigmaHQ rules name this technique/);
    expect(within(section).queryByText('Already mine')).toBeNull();
    await fireEvent.click(within(section).getByRole('checkbox', { name: 'Select Shell probe' }));
    await fireEvent.click(within(section).getByRole('button', { name: 'Import 1 into Test' }));
    await vi.waitFor(() => expect(api.getCoverage).toHaveBeenCalledTimes(2));
    expect(api.syncFromSigmaHQ).toHaveBeenCalledWith({
      organizationId: 'org-1', selection: { rules: ['rules/linux/a.yml'] }, autoCreateAlerts: false, initialState: 'test',
    });
  });

  it('says which imported rules were left switched off by the plan limit', async () => {
    api.syncFromSigmaHQ.mockResolvedValue({
      success: true, imported: 12, failed: 0, skipped: 0, unsupported: 0, errors: [], commitHash: 'r2026-12-01',
      warnings: ['A', 'B', 'C'].map((t) => `${t}: Added switched off: the plan's limit of active rules was reached during this import.`),
    });
    const section = await openTechnique();
    await fireEvent.click(await within(section).findByRole('checkbox', { name: 'Select Shell probe' }));
    await fireEvent.click(within(section).getByRole('button', { name: 'Import 1 into Test' }));
    expect(
      await within(section).findByText("12 rules imported, 3 of them switched off: the plan's limit of active rules was reached."),
    ).toBeTruthy();
  });

  it('offers no import to a member, and shows a failure as such', async () => {
    organizationStore.setCurrentOrganization({ ...org, role: 'member' as never });
    const section = await openTechnique();
    await within(section).findByText('Shell probe');
    expect(within(section).queryByRole('checkbox')).toBeNull();
    expect(within(section).queryByRole('button', { name: /into Test/ })).toBeNull();
    cleanup();
    api.getSigmaHQForTechnique.mockRejectedValue(new Error('boom'));
    const failed = await openTechnique();
    expect((await within(failed).findByRole('alert')).textContent).toBe('boom');
    expect(within(failed).queryByText('No SigmaHQ rule names this technique.')).toBeNull();
  });
});
