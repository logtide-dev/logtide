import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const store = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn() }));
const api = vi.hoisted(() => ({ getMonitorChannels: vi.fn(), setMonitorChannels: vi.fn(), previewDomain: vi.fn() }));
const logs = vi.hoisted(() => ({ getServices: vi.fn() }));
const projectsApi = vi.hoisted(() => ({ getProjects: vi.fn() }));
const caps = vi.hoisted(() => ({ floor: null as number | null }));

vi.mock('$lib/stores/monitoring', () => ({ monitoringStore: store }));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock('$lib/api/monitoring', () => api);
vi.mock('$lib/api/projects', () => ({ projectsAPI: projectsApi }));
vi.mock('$lib/api/logs', () => ({ logsAPI: logs }));
vi.mock('$lib/stores/capabilities', () => ({
  capabilitiesStore: { limitOf: (key: string) => (key === 'monitors.min_interval_seconds' ? caps.floor : null) },
}));
vi.mock('$lib/components/notification-channels/WillNotify.svelte', async () => ({
  default: (await import('../../../test-stubs/WillNotifyStub.svelte')).default,
}));
vi.mock('$lib/components/notification-channels/ChannelSelector.svelte', async () => ({
  default: (await import('../../../test-stubs/ChannelSelectorStub.svelte')).default,
}));

import { chooseSelectOption, openSelect } from '$lib/test-utils/select-field';
import MonitorForm from './MonitorForm.svelte';
import type { Monitor } from '$lib/api/monitoring';

const PROJECTS = [
  { id: 'proj-1', name: 'Main' },
  { id: 'proj-2', name: 'Other' },
];

function existing(over: Partial<Monitor> = {}): Monitor {
  return {
    id: 'm1',
    organizationId: 'org-1',
    projectId: 'proj-1',
    name: 'API',
    type: 'http',
    target: 'https://example.com',
    intervalSeconds: 120,
    timeoutSeconds: 10,
    gracePeriodSeconds: null,
    failureThreshold: 2,
    autoResolve: true,
    enabled: true,
    httpConfig: { method: 'GET' },
    severity: 'medium',
    displayName: null,
    groupName: null,
    displayOrder: 0,
    checkConfig: null,
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
    ...over,
  };
}

function renderForm(over: Record<string, unknown> = {}) {
  const props = {
    open: true,
    mode: 'create' as const,
    monitor: null,
    orgId: 'org-1',
    projectId: 'proj-1',
    projects: PROJECTS,
    onSaved: vi.fn(),
    ...over,
  };
  return { ...render(MonitorForm, { props }), props };
}

const TYPE_LABELS: Record<string, string | RegExp> = {
  ssl: /ssl/i,
  dns: /dns/i,
};

async function chooseType(type: string) {
  await chooseSelectOption(screen.getByLabelText('Type'), TYPE_LABELS[type] ?? type);
}

beforeEach(() => {
  projectsApi.getProjects.mockReset().mockResolvedValue({ projects: [] });
  caps.floor = null;
  store.create.mockReset().mockImplementation(async (input) => ({ ...existing(), id: 'new-1', ...input }));
  store.update.mockReset().mockImplementation(async (id, _org, patch) => ({ ...existing(), id, ...patch }));
  api.getMonitorChannels.mockReset().mockResolvedValue({ channels: [] });
  api.setMonitorChannels.mockReset().mockResolvedValue(null);
  logs.getServices.mockReset().mockResolvedValue([]);
});

describe('MonitorForm', () => {
  it('shows HTTP fields by default and SSL fields after choosing SSL certificate', async () => {
    renderForm();
    expect(screen.getByLabelText('URL')).toBeInTheDocument();
    expect(screen.queryByLabelText(/Warn when fewer than/)).toBeNull();
    await chooseType('ssl');
    expect(screen.getByLabelText(/Warn when fewer than/)).toBeInTheDocument();
    expect(screen.queryByLabelText('URL')).toBeNull();
    // SSL defaults replace untouched numeric fields.
    expect((screen.getByLabelText('Check interval (seconds)') as HTMLInputElement).value).toBe('3600');
    expect((screen.getByLabelText('Failure threshold') as HTMLInputElement).value).toBe('1');
  });

  it('keeps numeric fields the user edited when the type changes', async () => {
    renderForm();
    await fireEvent.input(screen.getByLabelText('Check interval (seconds)'), { target: { value: '90' } });
    await chooseType('dns');
    expect((screen.getByLabelText('Check interval (seconds)') as HTMLInputElement).value).toBe('90');
  });

  it('HTTP fields: method select, blank expected status hint "Any 2xx", header rows add and remove, body assertion', async () => {
    renderForm();
    const method = screen.getByLabelText('Method');
    expect(method).toHaveTextContent('GET');
    expect(await openSelect(method)).toEqual([
      'GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS',
    ]);
    await fireEvent.keyDown(method, { key: 'Escape' });
    expect(screen.getByLabelText('Expected status')).toHaveAttribute('placeholder', 'Any 2xx');

    await fireEvent.click(screen.getByRole('button', { name: 'Add header' }));
    expect(screen.getByLabelText('Header 1 name')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Add header' }));
    expect(screen.getByLabelText('Header 2 name')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Remove header 1' }));
    expect(screen.queryByLabelText('Header 2 name')).toBeNull();

    expect(screen.queryByLabelText('Text')).toBeNull();
    await chooseSelectOption(screen.getByLabelText('Response body check'), 'Contains text');
    expect(screen.getByLabelText('Text')).toBeInTheDocument();
    await chooseSelectOption(screen.getByLabelText('Response body check'), 'Matches regular expression');
    expect(screen.getByLabelText('Pattern')).toBeInTheDocument();
  });

  it('submit for ssl sends checkConfig.warnDays 14 and target host:port', async () => {
    const { props } = renderForm();
    await fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Cert' } });
    await chooseType('ssl');
    await fireEvent.input(screen.getByLabelText(/Host/), { target: { value: 'example.com:8443' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Create monitor' }));
    await waitFor(() => expect(store.create).toHaveBeenCalledTimes(1));
    const payload = store.create.mock.calls[0][0];
    expect(payload.type).toBe('ssl');
    expect(payload.target).toBe('example.com:8443');
    expect(payload.checkConfig).toEqual({ warnDays: 14 });
    await waitFor(() => expect(props.onSaved).toHaveBeenCalledTimes(1));
  });

  it('submit for dns sends recordType and expectedValue', async () => {
    renderForm();
    await fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'MX' } });
    await chooseType('dns');
    await fireEvent.input(screen.getByLabelText('Hostname'), { target: { value: 'example.com' } });
    await chooseSelectOption(screen.getByLabelText('Record type'), 'MX');
    await fireEvent.input(screen.getByLabelText('Expected value'), { target: { value: 'mx.example.com' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Create monitor' }));
    await waitFor(() => expect(store.create).toHaveBeenCalledTimes(1));
    expect(store.create.mock.calls[0][0].checkConfig).toEqual({
      recordType: 'MX',
      expectedValue: 'mx.example.com',
    });
  });

  it('blocks submit with inline errors for empty name and NaN interval', async () => {
    renderForm();
    await fireEvent.input(screen.getByLabelText('URL'), { target: { value: 'https://a.co' } });
    await fireEvent.input(screen.getByLabelText('Check interval (seconds)'), { target: { value: '' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Create monitor' }));
    expect(await screen.findByText('Enter a name')).toBeInTheDocument();
    expect(screen.getByText(/Enter a whole number between 30 and 86,400/)).toBeInTheDocument();
    expect(store.create).not.toHaveBeenCalled();
  });

  it('edit mode prefills values and saves channels with the selected ids', async () => {
    api.getMonitorChannels.mockResolvedValue({ channels: [{ id: 'ch-9' }] });
    const { props } = renderForm({ mode: 'edit', monitor: existing() });
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('API');
    expect((screen.getByLabelText('Check interval (seconds)') as HTMLInputElement).value).toBe('120');
    expect(screen.queryByLabelText('Type')).toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId('channel-selector').getAttribute('data-selected')).toBe('ch-9')
    );

    await fireEvent.click(screen.getByRole('button', { name: 'Pick channel one' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(store.update).toHaveBeenCalledTimes(1));
    expect(store.update.mock.calls[0][0]).toBe('m1');
    expect(store.update.mock.calls[0][2]).not.toHaveProperty('type');
    await waitFor(() =>
      expect(api.setMonitorChannels).toHaveBeenCalledWith('m1', 'org-1', ['ch-9', 'ch-1'])
    );
    await waitFor(() => expect(props.onSaved).toHaveBeenCalled());
  });

  it('edit mode does not overwrite destinations when they failed to load', async () => {
    api.getMonitorChannels.mockRejectedValue(new Error('boom'));
    renderForm({ mode: 'edit', monitor: existing() });
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load the current destinations/);
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(store.update).toHaveBeenCalledTimes(1));
    expect(api.setMonitorChannels).not.toHaveBeenCalled();
  });

  it('edit mode keeps Save disabled until destinations have loaded', async () => {
    let resolve!: (v: { channels: { id: string }[] }) => void;
    api.getMonitorChannels.mockReturnValue(new Promise((r) => (resolve = r)));
    renderForm({ mode: 'edit', monitor: existing() });
    expect((screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(true);
    resolve({ channels: [] });
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(false)
    );
  });

  it('renders WillNotify with eventType monitoring and the selected channel ids', async () => {
    renderForm();
    const node = screen.getByTestId('will-notify');
    expect(node.getAttribute('data-event-type')).toBe('monitoring');
    expect(node.getAttribute('data-project-id')).toBe('proj-1');
    await fireEvent.click(screen.getByRole('button', { name: 'Pick channel one' }));
    await waitFor(() =>
      expect(screen.getByTestId('will-notify').getAttribute('data-channel-ids')).toBe('ch-1')
    );
  });

  it('severity select offers the five severities', async () => {
    renderForm();
    const select = screen.getByLabelText('Severity');
    expect(select).toHaveTextContent('High');
    expect(await openSelect(select)).toEqual([
      'Critical', 'High', 'Medium', 'Low', 'Informational',
    ]);
  });

  it('auto-resolve checkbox is labelled "Resolve the incident automatically on recovery" and defaults on', () => {
    renderForm();
    const box = screen.getByLabelText('Resolve the incident automatically on recovery') as HTMLInputElement;
    expect(box.checked).toBe(true);
  });

  it('explains the two public status page fields', () => {
    renderForm();
    expect(screen.getByRole('group', { name: 'Public status page' })).toBeInTheDocument();
    const name = screen.getByLabelText('Public display name');
    expect(name).toHaveAccessibleDescription(/visitors see this instead of the internal name.*incidents/i);
    const group = screen.getByLabelText('Group');
    expect(group).toHaveAccessibleDescription(/listed together under this heading/i);
    expect(group).toHaveAttribute('placeholder', 'e.g. Website, API');
  });

  const withVisibility = (statusPageVisibility: string) => [{ id: 'proj-1', name: 'Main', statusPageVisibility }];

  it('says so when the project has no public status page, with a link to set it up', () => {
    renderForm({ projects: withVisibility('disabled') });
    expect(screen.getByTestId('no-status-page').textContent).toContain('no public status page');
    const link = screen.getByRole('link', { name: /set it up/i });
    expect(link).toHaveAttribute('href', '/dashboard/uptime?tab=status-page&project=proj-1');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it.each(['public', 'password', 'members_only'])('says nothing about a %s status page', (visibility) => {
    renderForm({ projects: withVisibility(visibility) });
    expect(screen.queryByTestId('no-status-page')).toBeNull();
    expect(projectsApi.getProjects).not.toHaveBeenCalled();
  });

  it('reads the project when the caller does not give it', async () => {
    projectsApi.getProjects.mockResolvedValue({ projects: withVisibility('disabled') });
    renderForm({ projects: [] });
    expect(await screen.findByTestId('no-status-page')).toBeInTheDocument();
    expect(projectsApi.getProjects).toHaveBeenCalledWith('org-1');
  });

  it('header remove buttons have aria-labels', async () => {
    renderForm({ mode: 'edit', monitor: existing({ httpConfig: { method: 'GET', headers: { A: '1', B: '2' } } }) });
    expect(screen.getByRole('button', { name: 'Remove header 1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove header 2' })).toBeInTheDocument();
  });

  it('duplicate mode creates a new monitor named "(copy)"', async () => {
    renderForm({ mode: 'duplicate', monitor: existing({ displayName: 'Public API' }) });
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('API (copy)');
    expect((screen.getByLabelText('Public display name') as HTMLInputElement).value).toBe('');
    await fireEvent.click(screen.getByRole('button', { name: 'Create monitor' }));
    await waitFor(() => expect(store.create).toHaveBeenCalledTimes(1));
    expect(store.update).not.toHaveBeenCalled();
  });

  it('shows the interval floor of the plan and starts at it', () => {
    caps.floor = 300;
    renderForm();
    expect(screen.getByText("Checks every 5 minutes or slower on this organization's plan.")).toBeInTheDocument();
    expect((screen.getByLabelText('Check interval (seconds)') as HTMLInputElement).value).toBe('300');
  });

  it('disables the interval presets under the floor', () => {
    caps.floor = 300;
    renderForm();
    expect(screen.getByRole('button', { name: '1 minute' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '5 minutes' })).not.toBeDisabled();
  });

  it('shows no floor hint without a floor', () => {
    renderForm();
    expect(screen.queryByText(/or slower on this organization/)).toBeNull();
    expect(screen.queryByRole('button', { name: '1 minute' })).toBeNull();
    expect(screen.queryByRole('button', { name: '5 minutes' })).toBeNull();
  });

  it('lets a monitor stored under a later floor be edited without touching its interval', async () => {
    caps.floor = 300;
    renderForm({ mode: 'edit', monitor: existing({ intervalSeconds: 60 }) });
    await waitFor(() => expect(api.getMonitorChannels).toHaveBeenCalled());
    await fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Renamed' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(store.update).toHaveBeenCalledTimes(1));
    const patch = store.update.mock.calls[0][2];
    expect(patch.name).toBe('Renamed');
    expect(patch).not.toHaveProperty('intervalSeconds');
  });

  it('still applies the floor when an edit changes the interval', async () => {
    caps.floor = 300;
    renderForm({ mode: 'edit', monitor: existing({ intervalSeconds: 60 }) });
    await waitFor(() => expect(api.getMonitorChannels).toHaveBeenCalled());
    await fireEvent.input(screen.getByLabelText('Check interval (seconds)'), { target: { value: '120' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(store.update).not.toHaveBeenCalled();
    expect(screen.getAllByText("Checks every 5 minutes or slower on this organization's plan.").length).toBeGreaterThan(0);
  });

  it('sends the interval when an edit changes it within the floor', async () => {
    caps.floor = 300;
    renderForm({ mode: 'edit', monitor: existing({ intervalSeconds: 60 }) });
    await waitFor(() => expect(api.getMonitorChannels).toHaveBeenCalled());
    await fireEvent.input(screen.getByLabelText('Check interval (seconds)'), { target: { value: '600' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(store.update).toHaveBeenCalledTimes(1));
    expect(store.update.mock.calls[0][2].intervalSeconds).toBe(600);
  });

  it('refuses to submit an interval under the floor', async () => {
    caps.floor = 300;
    renderForm();
    await fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'API' } });
    await fireEvent.input(screen.getByLabelText('URL'), { target: { value: 'https://example.com' } });
    await fireEvent.input(screen.getByLabelText('Check interval (seconds)'), { target: { value: '60' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Create monitor' }));
    expect(store.create).not.toHaveBeenCalled();
    expect(screen.getAllByText("Checks every 5 minutes or slower on this organization's plan.").length).toBeGreaterThan(0);
  });
});

describe('MonitorForm for a domain', () => {
  const domain = () =>
    existing({
      type: 'domain',
      target: 'google.de',
      intervalSeconds: 43200,
      httpConfig: null,
      checkConfig: { warningDays: 30, criticalDays: 7 },
    });

  it('shows the reduction, hides the up/down settings and asks for the date', async () => {
    api.getMonitorChannels.mockResolvedValue({ channels: [] });
    api.previewDomain.mockResolvedValue({
      domain: 'google.de',
      unicode: 'google.de',
      reduced: false,
      manualDateRequired: true,
    });
    renderForm({ mode: 'edit', monitor: domain() });

    expect((await screen.findByTestId('domain-preview')).textContent).toContain('google.de');
    expect(screen.queryByLabelText('Failure threshold')).toBeNull();
    expect(screen.queryByLabelText('Severity')).toBeNull();

    await fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    expect(await screen.findByText('Enter the expiry date')).toBeTruthy();
    expect(store.update).not.toHaveBeenCalled();
  });
});
