import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';

const m = vi.hoisted(() => ({
  getProjects: vi.fn(),
  updateProject: vi.fn(),
  deleteProject: vi.fn(),
  listKeys: vi.fn(),
  createKey: vi.fn(),
  deleteKey: vi.fn(),
  updateKey: vi.fn(),
  listEvents: vi.fn(),
  testMapping: vi.fn(),
  listReceivers: vi.fn(),
  createReceiver: vi.fn(),
  updateReceiver: vi.fn(),
  deleteReceiver: vi.fn(),
  firstSignal: vi.fn(),
  goto: vi.fn(),
  beforeNavigate: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('$app/state', () => ({
  page: { params: { id: 'p1' }, url: new URL('http://localhost/dashboard/projects/p1/settings') },
}));
vi.mock('$app/navigation', () => ({ goto: m.goto, beforeNavigate: m.beforeNavigate }));
const viewer = vi.hoisted(() => ({ role: 'owner' as 'owner' | 'admin' | 'member' }));

vi.mock('$lib/stores/organization', () => ({
  currentOrganization: {
    subscribe(run: (value: unknown) => void) {
      run({ id: 'o1', name: 'Acme', slug: 'acme', role: viewer.role });
      return () => {};
    },
  },
}));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: m.toastSuccess, error: m.toastError, info: vi.fn(), warning: vi.fn() },
}));
vi.mock('$lib/stores/checklist', () => ({ checklistStore: { completeItem: vi.fn() } }));
vi.mock('$lib/api/projects', () => ({
  projectsAPI: {
    getProjects: m.getProjects,
    updateProject: m.updateProject,
    deleteProject: m.deleteProject,
  },
}));
vi.mock('$lib/api/api-keys', () => ({
  apiKeysAPI: { list: m.listKeys, create: m.createKey, delete: m.deleteKey, update: m.updateKey },
}));
vi.mock('$lib/api/receivers', () => ({
  receiversAPI: {
    list: m.listReceivers,
    create: m.createReceiver,
    update: m.updateReceiver,
    delete: m.deleteReceiver,
    listEvents: m.listEvents,
    testMapping: m.testMapping,
  },
}));
vi.mock('$lib/api/project-health', () => ({
  projectHealthAPI: {
    getProjectHealth: vi.fn().mockResolvedValue({ settings: { silentEnabled: false, silentMinutes: 60, healthChannelIds: [] } }),
    updateSettings: vi.fn(),
  },
}));
vi.mock('$lib/api/notification-channels', () => ({ notificationChannelsAPI: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock('$lib/api/notification-routing', () => ({
  notificationRoutingAPI: { preview: vi.fn().mockResolvedValue({ destinations: [], fallback: 'owners_admins_email' }) },
}));
vi.mock('$lib/api/first-signal', () => ({ firstSignalAPI: { get: m.firstSignal } }));

import SettingsPage from './+page.svelte';
import { PROJECT_TRASH_TOAST } from '$lib/utils/project-trash';

const project = {
  id: 'p1',
  name: 'Checkout',
  description: 'Payments',
  createdAt: '2026-10-01T10:00:00.000Z',
  updatedAt: '2026-10-02T10:00:00.000Z',
};

const keys = [
  {
    id: 'k1',
    projectId: 'p1',
    name: 'Server key',
    keyPrefix: 'lp_ab12cd',
    type: 'write',
    allowedOrigins: null,
    createdAt: '2026-10-01T10:00:00.000Z',
    lastUsed: null,
    revoked: false,
  },
  {
    id: 'k2',
    projectId: 'p1',
    name: 'Old key',
    keyPrefix: null,
    type: 'full',
    allowedOrigins: ['https://a.example.com'],
    createdAt: '2026-01-01T10:00:00.000Z',
    lastUsed: '2026-10-03T10:00:00.000Z',
    revoked: false,
  },
];

const receivers = [
  {
    id: 'r1',
    projectId: 'p1',
    name: 'CI hook',
    adapterType: 'github',
    fieldMapping: null,
    enabled: true,
    createdAt: '2026-10-01T10:00:00.000Z',
    lastReceivedAt: null,
  },
];

async function renderLoaded() {
  render(SettingsPage);
  await screen.findByText('Server key');
}

beforeEach(() => {
  viewer.role = 'owner';
  for (const fn of Object.values(m)) fn.mockReset();
  m.getProjects.mockResolvedValue({ projects: [project] });
  m.listKeys.mockResolvedValue({ apiKeys: keys });
  m.listReceivers.mockResolvedValue({ receivers });
  m.firstSignal.mockResolvedValue({
    logs: true,
    traces: false,
    metrics: false,
    errors: false,
    firstAt: '2026-10-03T09:00:00.000Z',
    lastEventAt: '2026-10-03T10:00:00.000Z',
  });
  m.deleteKey.mockResolvedValue(undefined);
  m.deleteProject.mockResolvedValue(undefined);
  m.deleteReceiver.mockResolvedValue(undefined);
});

describe('project settings page', () => {
  it('renders the six sections with anchors the project side nav links to', async () => {
    await renderLoaded();
    for (const id of ['general', 'connect', 'api-keys', 'inbound-webhooks', 'notifications', 'danger-zone']) {
      expect(document.getElementById(id), id).not.toBeNull();
    }
    // The side nav lives in the project layout now.
    expect(screen.queryByRole('navigation', { name: 'Settings sections' })).toBeNull();
    expect(await screen.findByTestId('project-notification-settings')).toBeInTheDocument();
  });

  it('shows the key prefix and a muted note for keys created before 1.6', async () => {
    await renderLoaded();
    expect(screen.getByText('lp_ab12cd...')).toBeInTheDocument();
    expect(screen.getByText('Created before 1.6')).toBeInTheDocument();
  });

  it('shows the endpoints block, the snippets and the last event line', async () => {
    await renderLoaded();
    expect(screen.getByText('Ingest URL')).toBeInTheDocument();
    expect(screen.getByText('DSN template')).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'Platform' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/Last event/)).toBeInTheDocument());
    expect(m.firstSignal).toHaveBeenCalledWith('p1');
  });

it('offers the MCP configuration for full-access keys behind a toggle', async () => {    await renderLoaded();    expect(      screen.getByText('Full-access keys can also be used by AI agents through the MCP endpoint.'),    ).toBeInTheDocument();    expect(screen.queryByText('MCP endpoint')).toBeNull();    const toggle = screen.getByRole('button', { name: 'Show MCP configuration' });    expect(toggle).toHaveAttribute('aria-expanded', 'false');    await fireEvent.click(toggle);    expect(screen.getByText('MCP endpoint')).toBeInTheDocument();    expect(document.body.textContent).toContain('Bearer YOUR_TOKEN');    await fireEvent.click(screen.getByRole('button', { name: 'Hide MCP configuration' }));    expect(screen.queryByText('MCP endpoint')).toBeNull();  });
  it('deletes an API key through the confirm dialog', async () => {
    await renderLoaded();
    await fireEvent.click(screen.getByRole('button', { name: 'Delete API key Server key' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('heading', { name: 'Delete API key' })).toBeInTheDocument();
    expect(dialog.textContent).toContain('stop sending data');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete API key' }));
    await waitFor(() => expect(m.deleteKey).toHaveBeenCalledWith('p1', 'k1'));
    expect(m.toastSuccess).toHaveBeenCalledWith('API key deleted');
  });

  it('calls the section Receivers with a Create receiver button', async () => {
    await renderLoaded();
    expect(screen.getByRole('heading', { name: 'Receivers' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create receiver' })).toBeInTheDocument();
    expect(screen.getByText('CI hook')).toBeInTheDocument();
  });

  it('deletes a receiver through the confirm dialog', async () => {
    await renderLoaded();
    await fireEvent.click(screen.getByRole('button', { name: 'Delete receiver CI hook' }));
    const dialog = await screen.findByRole('alertdialog');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete receiver' }));
    await waitFor(() => expect(m.deleteReceiver).toHaveBeenCalledWith('p1', 'r1'));
    expect(m.toastSuccess).toHaveBeenCalledWith('Receiver deleted');
  });

  it('moves the project to the trash only after typing its name', async () => {
    await renderLoaded();
    await fireEvent.click(screen.getByRole('button', { name: 'Move to trash' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain(
      'Checkout stops accepting data and moves to the trash. You can restore it within 30 days.'
    );
    const confirm = within(dialog).getByRole('button', { name: 'Move to trash' });
    expect(confirm).toBeDisabled();
    await fireEvent.input(within(dialog).getByRole('textbox'), { target: { value: 'Checkout' } });
    expect(confirm).not.toBeDisabled();
    await fireEvent.click(confirm);
    await waitFor(() => expect(m.deleteProject).toHaveBeenCalledWith('o1', 'p1'));
    expect(m.toastSuccess).toHaveBeenCalledWith(PROJECT_TRASH_TOAST);
    expect(m.goto).toHaveBeenCalledWith('/dashboard/projects');
  });

  it('saves general changes with the short toast', async () => {
    m.updateProject.mockResolvedValue({});
    await renderLoaded();
    await fireEvent.input(screen.getByLabelText('Project name'), { target: { value: 'Checkout v2' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(m.updateProject).toHaveBeenCalledWith('o1', 'p1', {
        name: 'Checkout v2',
        description: 'Payments',
      })
    );
    expect(m.toastSuccess).toHaveBeenCalledWith('Project updated');
  });

  it('asks in a dialog before leaving with unsaved name changes, and not without them', async () => {
    await renderLoaded();
    const guard = m.beforeNavigate.mock.calls.at(-1)![0] as (nav: any) => void;
    const nav = () => ({
      cancel: vi.fn(),
      willUnload: false,
      from: { url: new URL('http://localhost/dashboard/projects/p1/settings') },
      to: { url: new URL('http://localhost/dashboard/logs?x=1') },
    });

    const clean = nav();
    guard(clean);
    expect(clean.cancel).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();

    await fireEvent.input(screen.getByLabelText('Project name'), { target: { value: 'Checkout v2' } });
    const dirty = nav();
    guard(dirty);
    expect(dirty.cancel).toHaveBeenCalled();
    let dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Discard unsaved changes?')).toBeInTheDocument();

    // Dismissing stays on the page.
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(m.goto).not.toHaveBeenCalled();

    guard(nav());
    dialog = await screen.findByRole('alertdialog');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Leave and discard' }));
    await waitFor(() => expect(m.goto).toHaveBeenCalledWith('/dashboard/logs?x=1'));
  });

  it('hides every change action from a member and keeps the data readable', async () => {
    viewer.role = 'member';
    await renderLoaded();
    expect(screen.getByText('CI hook')).toBeInTheDocument();
    expect(screen.getByLabelText('Project name')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    expect(screen.getByTestId('project-settings-readonly')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create API key' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete API key Server key' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create receiver' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete receiver CI hook' })).toBeNull();
    expect(screen.getByRole('switch', { name: 'Enable receiver CI hook' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Move to trash' })).toBeNull();
    expect(document.getElementById('danger-zone')).toBeNull();
  });

  it('shows the change actions to an admin', async () => {
    viewer.role = 'admin';
    await renderLoaded();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create API key' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Move to trash' })).toBeInTheDocument();
    expect(screen.queryByTestId('project-settings-readonly')).toBeNull();
  });

  it('never says successfully in toasts', async () => {
    await renderLoaded();
    await fireEvent.click(screen.getByRole('button', { name: 'Delete API key Server key' }));
    const dialog = await screen.findByRole('alertdialog');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete API key' }));
    await waitFor(() => expect(m.toastSuccess).toHaveBeenCalled());
    for (const call of m.toastSuccess.mock.calls) {
      expect(String(call[0])).not.toMatch(/successfully|!$/i);
    }
  });
});

describe('editing keys and receivers', () => {
  const generic = { ...receivers[0], id: 'r2', name: 'Builds', adapterType: 'generic', fieldMapping: { message: 'old', levelMap: { fatal: 'critical' } } };

  it('renames a key and changes its origins, never offering its type or the key', async () => {
    m.updateKey.mockResolvedValue(undefined);
    await renderLoaded();
    await fireEvent.click(screen.getByRole('button', { name: 'Edit API key Old key' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('type cannot be changed');
    expect(within(dialog).queryByRole('button', { name: /Write-only/ })).toBeNull();
    await fireEvent.input(within(dialog).getByLabelText('API key name'), { target: { value: 'New name' } });
    await fireEvent.input(within(dialog).getByLabelText(/Allowed origins/), { target: { value: '' } });
    expect(dialog.textContent).toContain('any origin or IP');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(m.updateKey).toHaveBeenCalledWith('p1', 'k2', {
        name: 'New name',
        allowedOrigins: null,
        expected: { name: 'Old key', allowedOrigins: ['https://a.example.com'] },
      }),
    );
    expect(m.toastSuccess).toHaveBeenCalledWith('API key updated');
    expect(m.createKey).not.toHaveBeenCalled();
  });

  it('tries a mapping on a past event before saving it, keeping what the dialog does not show', async () => {
    m.listReceivers.mockResolvedValue({ receivers: [generic] });
    m.listEvents.mockResolvedValue({
      events: [{ id: 'e1', receiverId: 'r2', status: 'processed', rawPayload: { text: 'Build failed' }, normalized: null, error: null, receivedAt: '2026-10-03T10:00:00.000Z' }],
    });
    m.testMapping.mockResolvedValue({ log: { message: 'Build failed', level: 'error', service: 'ci', time: '2026-10-03T10:00:00.000Z' }, error: null });
    m.updateReceiver.mockResolvedValue(undefined);
    await renderLoaded();
    await fireEvent.click(screen.getByRole('button', { name: 'Edit receiver Builds' }));
    const dialog = await screen.findByRole('dialog');
    await fireEvent.input(within(dialog).getByLabelText('Message path'), { target: { value: 'text' } });
    const test = within(dialog).getByRole('button', { name: 'Test mapping' });
    await waitFor(() => expect(test).not.toBeDisabled());
    await fireEvent.click(test);
    const mapping = { levelMap: { fatal: 'critical' }, message: 'text' };
    await waitFor(() => expect(m.testMapping).toHaveBeenCalledWith('p1', 'r2', { eventId: 'e1', fieldMapping: mapping, name: 'Builds' }));
    await waitFor(() => expect(within(dialog).getByTestId('mapping-result').textContent).toContain('Build failed'));
    expect(m.updateReceiver).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(m.updateReceiver).toHaveBeenCalledWith('p1', 'r2', {
        fieldMapping: mapping,
        expected: { name: 'Builds', fieldMapping: generic.fieldMapping },
      }),
    );
  });

  it('only renames a receiver whose adapter has no mapping', async () => {
    m.updateReceiver.mockResolvedValue(undefined);
    await renderLoaded();
    await fireEvent.click(screen.getByRole('button', { name: 'Edit receiver CI hook' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText('Message path')).toBeNull();
    await fireEvent.input(within(dialog).getByLabelText('Name'), { target: { value: 'CI' } });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(m.updateReceiver).toHaveBeenCalledWith('p1', 'r1', {
        name: 'CI',
        expected: { name: 'CI hook', fieldMapping: null },
      }),
    );
    expect(m.listEvents).not.toHaveBeenCalled();
  });

  it('offers no edit to a member', async () => {
    viewer.role = 'member';
    await renderLoaded();
    expect(screen.queryByRole('button', { name: /^Edit (API key|receiver)/ })).toBeNull();
  });

  it('sends only the rename, so a restriction set meanwhile stays', async () => {
    m.updateKey.mockResolvedValue(undefined);
    await renderLoaded();
    await fireEvent.click(screen.getByRole('button', { name: 'Edit API key Server key' }));
    const dialog = await screen.findByRole('dialog');
    await fireEvent.input(within(dialog).getByLabelText('API key name'), { target: { value: 'Renamed' } });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(m.updateKey).toHaveBeenCalledTimes(1));
    expect(m.updateKey.mock.calls[0][2]).not.toHaveProperty('allowedOrigins');
  });

  it('writes nothing when nothing changed', async () => {
    await renderLoaded();
    await fireEvent.click(screen.getByRole('button', { name: 'Edit API key Server key' }));
    const dialog = await screen.findByRole('dialog');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(m.updateKey).not.toHaveBeenCalled();
  });

  it('shows a refused write and reloads the list', async () => {
    m.updateKey.mockRejectedValue(new Error('Changed since you opened it. Name now: "Other".'));
    await renderLoaded();
    await fireEvent.click(screen.getByRole('button', { name: 'Edit API key Server key' }));
    const dialog = await screen.findByRole('dialog');
    await fireEvent.input(within(dialog).getByLabelText('API key name'), { target: { value: 'Mine' } });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toContain('Name now: "Other"'));
    expect(m.listKeys).toHaveBeenCalledTimes(2);
  });
});

describe('project settings when a list cannot be loaded', () => {
  it('shows an error with a retry instead of "no keys" or "no receivers"', async () => {
    m.listKeys.mockRejectedValue(new Error('Internal Server Error'));
    m.listReceivers.mockRejectedValue(new Error('Internal Server Error'));
    render(SettingsPage);
    expect(await screen.findByText('Could not load API keys')).toBeInTheDocument();
    expect(await screen.findByText('Could not load receivers')).toBeInTheDocument();
    expect(screen.queryByText('No API keys yet')).toBeNull();
    expect(screen.queryByText('No receivers yet')).toBeNull();
    m.listKeys.mockResolvedValue({ apiKeys: keys });
    await fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0]);
    expect(await screen.findByText('Server key')).toBeInTheDocument();
  });
});
