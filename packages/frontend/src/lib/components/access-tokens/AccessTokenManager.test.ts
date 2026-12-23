import { chooseRowAction } from '$lib/test-utils/row-menu';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cleanup, render, screen, waitFor, within, fireEvent } from '@testing-library/svelte';
import type { AccessTokenDto } from '@logtide/shared';
import { chooseSelectOption } from '$lib/test-utils/select-field';

Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.setPointerCapture ??= () => {};
Element.prototype.releasePointerCapture ??= () => {};
Element.prototype.scrollIntoView ??= () => {};

const api = vi.hoisted(() => ({
  listPersonal: vi.fn(),
  createPersonal: vi.fn(),
  revokePersonal: vi.fn(),
  listForOrg: vi.fn(),
  createForOrg: vi.fn(),
  revokeForOrg: vi.fn(),
}));
const projectsApi = vi.hoisted(() => ({ getProjects: vi.fn() }));
const orgsApi = vi.hoisted(() => ({ getOrganizations: vi.fn() }));

vi.mock('$lib/api/access-tokens', () => ({ accessTokensAPI: api }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: projectsApi }));
vi.mock('$lib/api/organizations', () => ({ organizationsAPI: orgsApi }));
vi.mock('$lib/config', () => ({
  getApiUrl: () => 'https://logs.example.com',
  getApiBaseUrl: () => 'https://logs.example.com/api/v1',
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import AccessTokenManager from './AccessTokenManager.svelte';

const token = (over: Partial<AccessTokenDto> = {}): AccessTokenDto => ({
  id: 't1',
  name: 'Claude Desktop',
  tokenPrefix: 'lta_ab12cd',
  ownerType: 'organization',
  organizationId: 'org-1',
  createdBy: { id: 'u1', name: 'Ada Lovelace' },
  scopes: ['logs', 'traces'],
  writeScopes: [],
  allProjects: true,
  projects: [],
  expiresAt: null,
  lastUsedAt: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  ...over,
});

const projects = [
  { id: 'p1', name: 'Web app', organizationId: 'org-1' },
  { id: 'p2', name: 'Billing API', organizationId: 'org-1' },
];

const WARNING = 'This token can change data in LogTide. Give it only to agents you trust.';
const FULL = 'lta_' + 'a'.repeat(64);

describe('AccessTokenManager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.listForOrg.mockResolvedValue({ tokens: [token()] });
    api.listPersonal.mockResolvedValue({ tokens: [] });
    projectsApi.getProjects.mockResolvedValue({ projects });
    orgsApi.getOrganizations.mockResolvedValue({
      organizations: [
        { id: 'org-1', name: 'Acme' },
        { id: 'org-2', name: 'Globex' },
      ],
    });
  });

  it('lists tokens with prefix, data kinds and project scope', async () => {
    api.listForOrg.mockResolvedValue({
      tokens: [
        token(),
        token({
          id: 't2',
          name: 'Scoped',
          tokenPrefix: 'lta_ffee00',
          scopes: ['alerts'],
          allProjects: false,
          projects: [
            { id: 'p1', name: 'Web app' },
            { id: 'p2', name: 'Billing API' },
          ],
        }),
      ],
    });
    render(AccessTokenManager, { mode: 'organization', organizationId: 'org-1' });
    expect(await screen.findByText('Claude Desktop')).toBeInTheDocument();
    expect(api.listForOrg).toHaveBeenCalledWith('org-1');
    expect(screen.getByText('lta_ab12cd...')).toBeInTheDocument();
    expect(screen.getByText('All projects')).toBeInTheDocument();
    expect(screen.getByText('2 projects')).toBeInTheDocument();
    expect(screen.getByText('Logs, Traces')).toBeInTheDocument();
    expect(screen.getByText('Alerts')).toBeInTheDocument();
    expect(screen.queryByText('Write')).not.toBeInTheDocument();
  });

  it('marks tokens that can write and flags the writable kinds', async () => {
    api.listForOrg.mockResolvedValue({
      tokens: [token({ scopes: ['logs', 'alerts', 'dashboards'], writeScopes: ['alerts'] })],
    });
    render(AccessTokenManager, { mode: 'organization', organizationId: 'org-1' });
    const write = await screen.findByText('Write');
    expect(write.nextElementSibling).toHaveTextContent('Alerts');
    expect(screen.getByText('Read').nextElementSibling).toHaveTextContent('Dashboards, Logs');
  });

  it('shows the creator in organization mode, Former member when the account is gone', async () => {
    api.listForOrg.mockResolvedValue({
      tokens: [token(), token({ id: 't2', name: 'Orphan', createdBy: null })],
    });
    render(AccessTokenManager, { mode: 'organization', organizationId: 'org-1' });
    expect(await screen.findByText('Claude Desktop')).toBeInTheDocument();
    expect(screen.getAllByText(/Created by/)).toHaveLength(2);
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.getByText('Former member')).toBeInTheDocument();
  });

  it('does not show the creator in personal mode', async () => {
    api.listPersonal.mockResolvedValue({
      tokens: [token({ ownerType: 'user', organizationId: null, createdBy: null })],
    });
    render(AccessTokenManager, { mode: 'personal' });
    expect(await screen.findByText('Claude Desktop')).toBeInTheDocument();
    expect(screen.queryByText(/Created by/)).not.toBeInTheDocument();
    expect(screen.queryByText('Former member')).not.toBeInTheDocument();
  });

  it('shows the expiry as a date with the year and flags expired tokens', async () => {
    api.listForOrg.mockResolvedValue({
      tokens: [
        token({ id: 'a', name: 'Past', expiresAt: '2020-12-31T17:20:47.000Z' }),
        token({ id: 'b', name: 'Future', expiresAt: '2999-12-31T12:00:00.000Z' }),
      ],
    });
    render(AccessTokenManager, { mode: 'organization', organizationId: 'org-1' });
    expect(await screen.findByText('Past')).toBeInTheDocument();
    expect(screen.getByText('Dec 31, 2020')).toBeInTheDocument();
    expect(screen.getByText('Dec 31, 2999')).toBeInTheDocument();
    expect(screen.getAllByText('Expired')).toHaveLength(1);
  });

  it('shows last used without seconds', async () => {
    api.listForOrg.mockResolvedValue({ tokens: [token({ lastUsedAt: '2020-06-15T10:20:47.000Z' })] });
    render(AccessTokenManager, { mode: 'organization', organizationId: 'org-1' });
    await screen.findByText('Claude Desktop');
    const cell = screen.getByText(/Jun 15/);
    expect(cell.textContent).not.toMatch(/:\d\d:\d\d/);
  });

  it('shows an empty state', async () => {
    api.listForOrg.mockResolvedValue({ tokens: [] });
    render(AccessTokenManager, { mode: 'organization', organizationId: 'org-1' });
    expect(await screen.findByText('No access tokens yet')).toBeInTheDocument();
  });

  it('shows a plain error when the list fails', async () => {
    api.listForOrg.mockRejectedValue(new Error('boom'));
    render(AccessTokenManager, { mode: 'organization', organizationId: 'org-1' });
    expect(await screen.findByText('Could not load access tokens')).toBeInTheDocument();
  });

  async function openDialog() {
    render(AccessTokenManager, { mode: 'organization', organizationId: 'org-1' });
    await screen.findByText('Claude Desktop');
    await fireEvent.click(screen.getByRole('button', { name: 'Create access token' }));
    return await screen.findByRole('dialog');
  }

  const typeName = (dialog: HTMLElement, value: string) =>
    fireEvent.input(within(dialog).getByLabelText('Name'), { target: { value } });

  const group = (dialog: HTMLElement, label: string) =>
    within(dialog).getByRole('radiogroup', { name: label });
  const pick = (dialog: HTMLElement, label: string, mode: string) =>
    fireEvent.click(within(group(dialog, label)).getByRole('radio', { name: mode }));

  it('shows nine data kinds with Off, Read and Read and write', async () => {
    const dialog = await openDialog();
    for (const label of ['Logs', 'Traces', 'Alerts', 'Metrics', 'Security', 'Errors', 'Monitoring', 'Dashboards', 'Sessions']) {
      const g = group(dialog, label);
      expect(within(g).getAllByRole('radio')).toHaveLength(3);
      expect(within(g).getByRole('radio', { name: 'Off' })).toBeInTheDocument();
      expect(within(g).getByRole('radio', { name: 'Read' })).toBeInTheDocument();
    }
    for (const label of ['Logs', 'Traces', 'Metrics', 'Sessions']) {
      expect(within(group(dialog, label)).getByRole('radio', { name: 'Read and write' })).toBeDisabled();
    }
    for (const label of ['Alerts', 'Security', 'Errors', 'Monitoring', 'Dashboards']) {
      expect(within(group(dialog, label)).getByRole('radio', { name: 'Read and write' })).toBeEnabled();
    }
  });

  it('says what Security means for a token of the organization, and only there', async () => {
    const dialog = await openDialog();
    expect(within(dialog).getByText(/counts as an admin.*risk scores of people.*changes role or leaves/)).toBeInTheDocument();
    cleanup();
    render(AccessTokenManager, { mode: 'personal' });
    await fireEvent.click(await screen.findByRole('button', { name: 'Create access token' }));
    expect(within(await screen.findByRole('dialog')).queryByText(/counts as an admin/)).not.toBeInTheDocument();
  });

  it('explains why Read and write is unavailable for read-only kinds', async () => {
    const dialog = await openDialog();
    const radio = within(group(dialog, 'Logs')).getByRole('radio', { name: 'Read and write' });
    expect(radio.closest('label')).toHaveAttribute('title', 'This data kind is read-only');
    const hintId = radio.getAttribute('aria-describedby');
    expect(hintId).toBeTruthy();
    expect(document.getElementById(hintId as string)).toHaveTextContent('This data kind is read-only');
    const writable = within(group(dialog, 'Alerts')).getByRole('radio', { name: 'Read and write' });
    expect(writable).not.toHaveAttribute('aria-describedby');
    expect(writable.closest('label')).not.toHaveAttribute('title');
  });

  it('shows a message next to Create when every data kind is Off', async () => {
    const dialog = await openDialog();
    expect(within(dialog).queryByText('Select at least one data kind')).not.toBeInTheDocument();
    await pick(dialog, 'Logs', 'Off');
    await pick(dialog, 'Traces', 'Off');
    await pick(dialog, 'Alerts', 'Off');
    expect(within(dialog).getByText('Select at least one data kind')).toBeInTheDocument();
    await pick(dialog, 'Logs', 'Read');
    expect(within(dialog).queryByText('Select at least one data kind')).not.toBeInTheDocument();
  });

  it('defaults to Logs, Traces and Alerts on Read', async () => {
    const dialog = await openDialog();
    for (const label of ['Logs', 'Traces', 'Alerts']) {
      expect(within(group(dialog, label)).getByRole('radio', { name: 'Read' })).toBeChecked();
    }
    for (const label of ['Metrics', 'Security', 'Errors', 'Monitoring', 'Dashboards', 'Sessions']) {
      expect(within(group(dialog, label)).getByRole('radio', { name: 'Off' })).toBeChecked();
    }
    expect(within(dialog).queryByText(WARNING)).not.toBeInTheDocument();
  });

  it('disables Create until a name and one data kind are set', async () => {
    const dialog = await openDialog();
    const submit = within(dialog).getByRole('button', { name: 'Create token' });
    expect(submit).toBeDisabled();

    await typeName(dialog, 'Agent');
    expect(submit).toBeEnabled();

    await pick(dialog, 'Logs', 'Off');
    await pick(dialog, 'Traces', 'Off');
    await pick(dialog, 'Alerts', 'Off');
    expect(submit).toBeDisabled();
  });

  it('sends scopes and writeScopes and warns when anything can write', async () => {
    api.createForOrg.mockResolvedValue({ token: FULL, record: token({ id: 't9' }) });
    const dialog = await openDialog();
    await typeName(dialog, 'Agent');
    await pick(dialog, 'Alerts', 'Read and write');
    await pick(dialog, 'Errors', 'Read and write');
    await pick(dialog, 'Metrics', 'Read');
    await pick(dialog, 'Traces', 'Off');
    expect(within(dialog).getByText(WARNING)).toBeInTheDocument();
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Create token' }));
    await waitFor(() => expect(api.createForOrg).toHaveBeenCalledTimes(1));
    const sent = api.createForOrg.mock.calls[0][1];
    expect(sent.scopes).toEqual(['logs', 'alerts', 'metrics', 'errors']);
    expect(sent.writeScopes).toEqual(['alerts', 'errors']);
  });

  it('drops the warning when write is switched back', async () => {
    const dialog = await openDialog();
    await pick(dialog, 'Alerts', 'Read and write');
    expect(within(dialog).getByText(WARNING)).toBeInTheDocument();
    await pick(dialog, 'Alerts', 'Read');
    expect(within(dialog).queryByText(WARNING)).not.toBeInTheDocument();
  });

  it('sends empty projectIds with allProjects and shows the token once', async () => {
    api.createForOrg.mockResolvedValue({ token: FULL, record: token({ id: 't9' }) });
    const dialog = await openDialog();
    await typeName(dialog, 'Agent');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Create token' }));

    await waitFor(() => expect(api.createForOrg).toHaveBeenCalledTimes(1));
    expect(api.createForOrg).toHaveBeenCalledWith('org-1', {
      name: 'Agent',
      scopes: ['logs', 'traces', 'alerts'],
      writeScopes: [],
      allProjects: true,
      projectIds: [],
      expiresAt: null,
    });
    expect((await screen.findAllByText(FULL)).length).toBeGreaterThan(0);
    expect(screen.getByText(/will not be shown again/i)).toBeInTheDocument();
    expect(document.body.textContent).toContain('"mcpServers"');
    expect(document.body.textContent).toContain('https://logs.example.com/mcp');

    await fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.textContent).not.toContain(FULL);
  });

  it('explains why Create is disabled when no project is ticked', async () => {
    const dialog = await openDialog();
    await typeName(dialog, 'Agent');
    await fireEvent.click(within(dialog).getByRole('radio', { name: 'Selected projects' }));
    expect(await within(dialog).findByText('0 selected')).toBeInTheDocument();
    expect(within(dialog).getByText('Select at least one project.')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Create token' })).toBeDisabled();
    await fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'Web app' }));
    expect(within(dialog).queryByText('Select at least one project.')).not.toBeInTheDocument();
  });

  it('sends the selected projects and the chosen expiry', async () => {
    api.createForOrg.mockResolvedValue({ token: 'lta_x', record: token() });
    const dialog = await openDialog();
    await typeName(dialog, 'Scoped');
    await fireEvent.click(within(dialog).getByRole('radio', { name: 'Selected projects' }));
    const submit = within(dialog).getByRole('button', { name: 'Create token' });
    expect(submit).toBeDisabled();
    await fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'Billing API' }));
    expect(submit).toBeEnabled();

    await chooseSelectOption(within(dialog).getByRole('combobox', { name: 'Expires' }), '30 days');

    const before = Date.now();
    await fireEvent.click(submit);
    await waitFor(() => expect(api.createForOrg).toHaveBeenCalled());
    const sent = api.createForOrg.mock.calls[0][1];
    expect(sent.allProjects).toBe(false);
    expect(sent.projectIds).toEqual(['p2']);
    const ms = new Date(sent.expiresAt).getTime() - before;
    expect(ms).toBeGreaterThan(29 * 86400_000);
    expect(ms).toBeLessThan(31 * 86400_000);
  });

  it('filters the project list with the search box', async () => {
    const dialog = await openDialog();
    await fireEvent.click(within(dialog).getByRole('radio', { name: 'Selected projects' }));
    const search = await within(dialog).findByPlaceholderText('Search projects');
    await fireEvent.input(search, { target: { value: 'bill' } });
    expect(within(dialog).queryByRole('checkbox', { name: 'Web app' })).toBeNull();
    expect(within(dialog).getByRole('checkbox', { name: 'Billing API' })).toBeInTheDocument();
  });

  it('shows the error from a rejected create and keeps the dialog open', async () => {
    api.createForOrg.mockRejectedValue(new Error('Access token limit reached'));
    const dialog = await openDialog();
    await typeName(dialog, 'Agent');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Create token' }));
    expect(await within(dialog).findByText('Access token limit reached')).toBeInTheDocument();
  });

  it('revokes only after confirmation', async () => {
    api.revokeForOrg.mockResolvedValue(undefined);
    render(AccessTokenManager, { mode: 'organization', organizationId: 'org-1' });
    await screen.findByText('Claude Desktop');
    await chooseRowAction('Claude Desktop', 'Revoke');
    expect(api.revokeForOrg).not.toHaveBeenCalled();
    const confirm = await screen.findByRole('alertdialog');
    await fireEvent.click(within(confirm).getByRole('button', { name: 'Revoke token' }));
    await waitFor(() => expect(api.revokeForOrg).toHaveBeenCalledWith('org-1', 't1'));
  });

  it('personal mode lists every accessible project grouped by organization', async () => {
    projectsApi.getProjects.mockImplementation(async (orgId: string) => ({
      projects: orgId === 'org-1' ? [projects[0]] : [{ id: 'p3', name: 'Shop', organizationId: 'org-2' }],
    }));
    render(AccessTokenManager, { mode: 'personal' });
    await fireEvent.click(await screen.findByRole('button', { name: 'Create access token' }));
    const dialog = await screen.findByRole('dialog');
    await fireEvent.click(within(dialog).getByRole('radio', { name: 'Selected projects' }));
    expect(await within(dialog).findByText('Acme')).toBeInTheDocument();
    expect(within(dialog).getByText('Globex')).toBeInTheDocument();
    expect(within(dialog).getByRole('checkbox', { name: 'Shop' })).toBeInTheDocument();
    expect(api.listPersonal).toHaveBeenCalled();
    expect(api.listForOrg).not.toHaveBeenCalled();
  });
});
