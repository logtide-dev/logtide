import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({ goto: vi.fn(), afterNavigate: vi.fn() }));

const api = vi.hoisted(() => ({
  setAttackScope: vi.fn(),
  getCoverage: vi.fn(),
  getNavigatorLayer: vi.fn(),
  getRecentDetections: vi.fn(),
  getProjects: vi.fn(),
  getSigmaHQForTechnique: vi.fn(),
  syncFromSigmaHQ: vi.fn(),
  listRules: vi.fn(),
  bulk: vi.fn(),
  getRulesForCategory: vi.fn(),
  listPacks: vi.fn(),
  suggestions: vi.fn(),
  listMappings: vi.fn(),
  previewImpact: vi.fn(),
  testSummaries: vi.fn(),
}));

vi.mock('$lib/api/siem', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/api/siem')>()),
  getCoverage: api.getCoverage,
  setAttackScope: api.setAttackScope,
  getNavigatorLayer: api.getNavigatorLayer,
  getRecentDetections: api.getRecentDetections,
  getSigmaHQForTechnique: api.getSigmaHQForTechnique,
}));
vi.mock('$lib/api/sigma', () => ({
  sigmaAPI: {
    syncFromSigmaHQ: api.syncFromSigmaHQ,
    listRules: api.listRules,
    bulk: api.bulk,
    getRulesForCategory: api.getRulesForCategory,
  },
}));
vi.mock('$lib/api/detection-packs', () => ({ detectionPacksAPI: { listPacks: api.listPacks } }));
vi.mock('$lib/api/sigma-tuning', () => ({
  sigmaTuningAPI: { suggestions: api.suggestions, listMappings: api.listMappings, previewImpact: api.previewImpact },
}));
vi.mock('$lib/api/sigma-testing', () => ({ sigmaTestingAPI: { testSummaries: api.testSummaries } }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: api.getProjects } }));

import { render, screen, fireEvent, cleanup, within } from '@testing-library/svelte';
import { page } from '$app/state';
import { goto } from '$app/navigation';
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
  api.listRules.mockReset().mockResolvedValue({ rules: [] });
  api.bulk.mockReset().mockResolvedValue({ affected: 1 });
  api.getRulesForCategory.mockReset().mockResolvedValue({ rules: [] });
  api.listPacks.mockReset().mockResolvedValue({ packs: [] });
  api.suggestions.mockReset().mockResolvedValue({ suggestions: [], complete: true });
  api.listMappings.mockReset().mockResolvedValue({ mappings: [] });
  api.previewImpact.mockReset().mockResolvedValue({ rulesWoken: 0, sampleLogs: 0, detections: 0, byRule: [], services: [], truncated: false });
  api.testSummaries.mockReset().mockResolvedValue({ summaries: [] });
  vi.mocked(goto).mockReset();
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ ...org });
});

afterEach(() => cleanup());

const at = (query: string) => ((page as { url: URL }).url = new URL(`http://localhost/dashboard/security/coverage${query}`));
const tactic = () => screen.findByRole('button', { name: /^Initial Access/ });
/** The tactic row opened: its techniques are on screen. */
async function openTactic() {
  await fireEvent.click(await tactic());
}

describe('ATT&CK coverage page', () => {
  it('says first how far you are, in one line, with what covered means behind the help', async () => {
    render(Page);
    expect(await screen.findByRole('heading', { name: '0 of 2 techniques covered' })).toBeTruthy();
    expect(screen.getByText(/Nobody covers all of them/)).toHaveTextContent('No rule of yours can match the logs you send yet');
    expect(screen.queryByText(/not that you are protected/)).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'What covered means' }));
    expect(await screen.findByText(/not that you are protected/)).toBeTruthy();
    expect(screen.getByText(/The MITRE Corporation/)).toBeTruthy();
  });

  it('lists the tactics with a sentence, and unfolds one: what has rules first, the rest on request', async () => {
    render(Page);
    const row = await tactic();
    expect(row).toHaveTextContent('The attacker finds a way in');
    expect(row).toHaveTextContent('0 of 2');
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: /^T1190/ })).toBeNull();

    await fireEvent.click(row);
    const limited = screen.getByRole('button', { name: 'T1190 Exploit Public-Facing Application: limited, 1 rule, 0 detections' });
    expect(limited).toHaveTextContent('Web exploit');
    expect(screen.queryByRole('button', { name: /^T1133/ })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Show 1 more' }));
    expect(screen.getByRole('button', { name: /^T1133 / })).toBeTruthy();
  });

  it('opens the matrix at an address of its own, with the filters', async () => {
    at('?state=limited&project=p1');
    render(Page);
    const link = await screen.findByRole('link', { name: 'Open the matrix' });
    const query = new URLSearchParams(link.getAttribute('href')!);
    expect(Object.fromEntries(query)).toEqual({ state: 'limited', project: 'p1', view: 'matrix' });
  });

  it('writes the filters in the address and keeps what else is there', async () => {
    at('?project=p1');
    render(Page);
    await tactic();
    await fireEvent.input(screen.getByRole('searchbox', { name: 'Search techniques' }), { target: { value: 'remote' } });
    await vi.waitFor(() => expect(goto).toHaveBeenCalled());
    expect(vi.mocked(goto).mock.calls.at(-1)?.[0]).toBe('?project=p1&q=remote');
    expect(screen.getByRole('button', { name: /^T1133 / })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^T1190/ })).toBeNull();
  });

  it('explains a limited technique and lists its rules', async () => {
    render(Page);
    await openTactic();
    await fireEvent.click(screen.getByRole('button', { name: /^T1190/ }));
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
    await tactic();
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
    await tactic();
    await fireEvent.click(screen.getByRole('button', { name: 'More filters' }));
    await fireEvent.click(await screen.findByRole('checkbox', { name: 'Seen by external sources' }));
    const seen = screen.getByRole('button', { name: /^T1133 External Remote Services.*3 seen from Wazuh/ });
    expect(within(seen).getByTestId('external-mark')).toHaveTextContent('External 3');
    expect(screen.queryByRole('button', { name: /^T1190/ })).toBeNull();
  });
});

describe('the matrix', () => {
  beforeEach(() => at('?view=matrix'));

  it('leads back, asks for no next steps, and says that it scrolls sideways', async () => {
    render(Page);
    expect(await screen.findByText(/scroll sideways to see them all/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to the list by tactic' }).getAttribute('href')).toBe('/dashboard/security/coverage');
    expect(screen.queryByRole('heading', { name: 'What to do next' })).toBeNull();
    expect(api.listPacks).not.toHaveBeenCalled();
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
});

describe('what to do next', () => {
  const steps = () => screen.findByRole('region', { name: 'What to do next' });
  const tested = {
    ...coverage,
    rules: [{ ...coverage.rules[0], state: 'test', readiness: 'can_match' }],
  };

  it('moves tested rules to production after showing what they did, with a way back', async () => {
    api.getCoverage.mockResolvedValue(tested);
    render(Page);
    const region = await steps();
    await fireEvent.click(await within(region).findByRole('button', { name: /^Review and move/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(api.bulk).not.toHaveBeenCalled();
    const confirm = within(dialog).getByRole('button', { name: 'Move to production' });
    await vi.waitFor(() => expect(confirm).toBeEnabled());
    await fireEvent.click(confirm);
    await vi.waitFor(() => expect(api.bulk).toHaveBeenCalledWith('org-1', ['r1'], 'set_state', 'production'));
    // The coverage and the steps are read again.
    await vi.waitFor(() => expect(api.listPacks).toHaveBeenCalledTimes(2));
  });

  it('adds the chosen SigmaHQ rules in test, for logs that arrive', async () => {
    api.listMappings.mockResolvedValue({ mappings: [{ id: 'm', projectId: null, servicePattern: 'edge', category: 'webserver', product: null, service: null }] });
    api.getRulesForCategory.mockResolvedValue({
      rules: [
        { path: 'rules/web/a.yml', title: 'Remote one', level: 'high', tags: ['attack.t1133'] },
        { path: 'rules/web/b.yml', title: 'Remote two', level: 'low', tags: ['attack.t1133'] },
      ],
    });
    render(Page);
    await fireEvent.click(await within(await steps()).findByRole('button', { name: /Add 2 SigmaHQ rules for web servers/ }));
    const dialog = await screen.findByRole('dialog');
    await fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Select Remote two' }));
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Add 1 rule in test' }));
    await vi.waitFor(() =>
      expect(api.syncFromSigmaHQ).toHaveBeenCalledWith({
        organizationId: 'org-1', selection: { rules: ['rules/web/a.yml'] }, autoCreateAlerts: false, initialState: 'test',
      }),
    );
  });

  it('does not offer SigmaHQ rules a server cannot add', async () => {
    api.getSigmaHQForTechnique.mockResolvedValue({ ...sigmahq, importable: false });
    api.listMappings.mockResolvedValue({ mappings: [{ id: 'm', projectId: null, servicePattern: 'edge', category: 'webserver', product: null, service: null }] });
    render(Page);
    expect(await within(await steps()).findByText(/Nothing to suggest/)).toBeTruthy();
    expect(api.getRulesForCategory).not.toHaveBeenCalled();
  });

  it('opens the confirmation of a log source that rules wait for', async () => {
    api.listRules.mockImplementation(async (q: { readiness: string[] }) => ({
      rules: q.readiness.includes('no_logs') ? [{ id: 'r1', logsource: { category: 'webserver' } }] : [],
    }));
    api.suggestions.mockResolvedValue({
      suggestions: [{ service: 'edge', kind: 'nginx', reason: 'service_name', targets: [{ category: 'webserver' }] }], complete: true,
    });
    render(Page);
    await fireEvent.click(await within(await steps()).findByRole('button', { name: /^Review and confirm/ }));
    expect(await screen.findByRole('dialog', { name: 'Confirm what edge sends' })).toBeTruthy();
  });

  it('says when something could not be looked at, and keeps the other steps', async () => {
    api.getCoverage.mockResolvedValue(tested);
    api.listPacks.mockRejectedValue(new Error('boom'));
    render(Page);
    const region = await steps();
    expect(await within(region).findByText(/there may be more/)).toBeTruthy();
    expect(within(region).getByText('Move 1 rule from test to production')).toBeTruthy();
  });

  it('shows a member the steps without the buttons that change rules', async () => {
    organizationStore.setCurrentOrganization({ ...org, role: 'member' as never });
    api.getCoverage.mockResolvedValue(tested);
    render(Page);
    const region = await steps();
    expect(await within(region).findByText('Move 1 rule from test to production')).toBeTruthy();
    expect(within(region).queryByRole('button')).toBeNull();
    expect(api.suggestions).not.toHaveBeenCalled();
  });
});

describe('SigmaHQ rules of a technique', () => {
  async function openTechnique() {
    render(Page);
    await openTactic();
    await fireEvent.click(screen.getByRole('button', { name: /^T1190/ }));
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
