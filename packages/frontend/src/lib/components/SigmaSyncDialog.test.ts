import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/svelte';

const api = vi.hoisted(() => ({
  getCategoryTree: vi.fn(),
  getRulesForCategory: vi.fn(),
  searchRules: vi.fn(),
  syncFromSigmaHQ: vi.fn(),
  getSigmaHQ: vi.fn(),
  updateRule: vi.fn(),
  getSigmaRuleChannels: vi.fn(),
}));

vi.mock('$lib/api/sigma', () => ({
  sigmaAPI: {
    getCategoryTree: api.getCategoryTree,
    getRulesForCategory: api.getRulesForCategory,
    searchRules: api.searchRules,
    syncFromSigmaHQ: api.syncFromSigmaHQ,
    getSigmaHQ: api.getSigmaHQ,
    updateRule: api.updateRule,
  },
}));
vi.mock('$lib/api/notification-channels', () => ({
  notificationChannelsAPI: { getSigmaRuleChannels: api.getSigmaRuleChannels },
}));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock('$lib/stores/checklist', () => ({ checklistStore: { completeItem: vi.fn() } }));
vi.mock('$lib/components/notification-channels', async () => ({
  ChannelSelector: (await import('./test-doubles/ChannelSelectorStub.svelte')).default,
}));
vi.mock('$lib/components/notification-channels/WillNotify.svelte', async () => ({
  default: (await import('./test-doubles/WillNotifyStub.svelte')).default,
}));

import SigmaSyncDialog from './SigmaSyncDialog.svelte';
import SigmaTreeMultiSelect from './SigmaTreeMultiSelect.svelte';
import EditSigmaChannelsDialog from './EditSigmaChannelsDialog.svelte';
import { organizationStore } from '$lib/stores/organization';

const sigmahq = (extra: object = {}) => ({
  releases: [{ tag: 'r2026-07-01', publishedAt: '2026-07-09T14:51:34.000Z' }],
  newerThanRelease: 0,
  problem: null,
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  api.getCategoryTree.mockResolvedValue({
    tree: [{ name: 'windows', path: 'rules/windows', type: 'category', ruleCount: 12 }],
  });
  api.getRulesForCategory.mockResolvedValue({ rules: [] });
  api.getSigmaHQ.mockResolvedValue({ sigmahq: sigmahq() });
  api.getSigmaRuleChannels.mockResolvedValue([]);
  organizationStore.setCurrentOrganization({
    id: 'org-1',
    name: 'Acme',
    slug: 'acme',
    ownerId: 'u1',
    role: 'owner',
    retentionDays: 90,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  });
});

afterEach(() => {
  cleanup();
});

describe('SigmaSyncDialog', () => {
  it('uses sentence case for the select rules label', async () => {
    render(SigmaSyncDialog, { open: true, organizationId: 'org-1' });
    expect(await screen.findByText('Select rules to import')).toBeTruthy();
    expect(screen.queryByText('Select Rules to Import')).toBeNull();
  });

  it('says new rules start in test and notify nobody, or what was chosen instead', async () => {
    render(SigmaSyncDialog, { open: true, organizationId: 'org-1' });
    const note = await screen.findByTestId('sync-start-state');
    expect(note.textContent).toContain('start in Test');
    expect(note.textContent).toContain('notify nobody until you promote them');
    expect(screen.getByRole('link', { name: 'Rule sources' }).getAttribute('href')).toBe('/dashboard/security/rules/sources');
    cleanup();
    api.getSigmaHQ.mockResolvedValue({ sigmahq: sigmahq({ initialState: 'production' }) });
    render(SigmaSyncDialog, { open: true, organizationId: 'org-1' });
    await screen.findByText(/start in Production/);
  });

  it('says which release the rules come from, and which of yours are newer', async () => {
    api.getSigmaHQ.mockResolvedValue({ sigmahq: sigmahq({ newerThanRelease: 12 }) });
    render(SigmaSyncDialog, { open: true, organizationId: 'org-1' });
    const source = await screen.findByTestId('sigmahq-source');
    expect(source.textContent).toContain('r2026-07-01');
    expect(source.textContent).toContain('2026');
    expect(source.textContent?.replace(/\s+/g, ' ')).toContain(
      '12 of your rules are newer than this release. They stay as they are until SigmaHQ publishes a newer one.'
    );
    expect(api.getSigmaHQ).toHaveBeenCalledWith('org-1');
  });

  it('explains why nothing can be imported on a server that never reached GitHub', async () => {
    api.getSigmaHQ.mockResolvedValue({ sigmahq: sigmahq({ releases: [] }) });
    render(SigmaSyncDialog, { open: true, organizationId: 'org-1' });
    expect((await screen.findByTestId('sigmahq-source')).textContent).toMatch(/no SigmaHQ package yet/);
    await fireEvent.click(await screen.findByRole('checkbox', { name: 'Select category windows' }));
    expect((screen.getByRole('button', { name: /^Import 1 item/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('works without an answer about the source', async () => {
    api.getSigmaHQ.mockRejectedValue(new Error('no'));
    render(SigmaSyncDialog, { open: true, organizationId: 'org-1' });
    expect(await screen.findByText('Select rules to import')).toBeTruthy();
    expect(screen.queryByTestId('sigmahq-source')).toBeNull();
  });
});

describe('SigmaTreeMultiSelect', () => {
  it('expand buttons and checkboxes have aria-labels', async () => {
    render(SigmaTreeMultiSelect, { onSelectionChange: vi.fn() });
    const expand = await screen.findByRole('button', { name: 'Expand windows' });
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('checkbox', { name: 'Select category windows' })).toBeTruthy();
    await fireEvent.click(expand);
    expect(await screen.findByRole('button', { name: 'Collapse windows' })).toBeTruthy();
  });
});

describe('EditSigmaChannelsDialog', () => {
  it('renders the routing preview for sigma', async () => {
    const rule = { id: 'rule-1', title: 'Brute force', level: 'high' } as never;
    render(EditSigmaChannelsDialog, { open: true, rule });
    const line = await screen.findByTestId('will-notify');
    expect(line.getAttribute('data-event-type')).toBe('sigma');
    expect(screen.getByText('Edit destinations')).toBeTruthy();
  });
});
