import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  definitions: vi.fn(),
  preview: vi.fn(),
  create: vi.fn(),
  services: vi.fn(),
  getProjects: vi.fn(),
  getAlertRules: vi.fn(),
  list: vi.fn(),
}));
vi.mock('$lib/api/detectors', () => ({ detectorsAPI: h }));
vi.mock('$lib/api/projects', () => ({ projectsAPI: { getProjects: h.getProjects } }));
vi.mock('$lib/api/alerts', () => ({ alertsAPI: { getAlertRules: h.getAlertRules } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/components/notification-channels/ChannelSelector.svelte', async () => ({
  default: (await import('../../../../../test-stubs/ChannelSelectorStub.svelte')).default,
}));

import Page from './+page.svelte';
import { organizationStore } from '$lib/stores/organization';
import { page } from '$app/state';

const as = (role: string) => {
  organizationStore.clear();
  organizationStore.setCurrentOrganization({ id: 'org-1', name: 'Acme', slug: 'acme', role } as never);
};
const at = (query: string) => {
  (page as { url: URL }).url = new URL(`http://localhost/dashboard/security/detectors/new${query}`);
};

beforeEach(() => {
  localStorage.clear();
  Object.values(h).forEach((m) => m.mockReset());
  h.getProjects.mockResolvedValue({ projects: [] });
  h.getAlertRules.mockResolvedValue({ alertRules: [] });
  h.definitions.mockResolvedValue({
    limits: 'It does not see someone who signs in only at night.',
    definitions: [
      {
        id: 'sshd',
        name: 'SSH sign-ins (sshd)',
        description: '',
        source: { name: 'sshd', query: 'q', userFields: ['u'], ipFields: ['i'], geoField: 'g' },
        pipeline: [],
      },
    ],
  });
  h.preview.mockResolvedValue({
    logs: 3,
    signIns: 3,
    users: 1,
    alerts: [],
    truncated: false,
    unreadable: { noUser: 0, noPlace: 0 },
  });
  h.create.mockResolvedValue({ id: 'new' });
  h.list.mockResolvedValue([]);
  as('admin');
});

describe('new detector', () => {
  it('says the limit is reached before the form is filled in', async () => {
    h.list.mockResolvedValue(Array.from({ length: 20 }, () => ({})));
    at('?type=impossible_travel');
    render(Page);
    expect(await screen.findByText(/has 20 detectors, the most it can have/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save as draft' })).toBeDisabled();
    expect(screen.getByText('Sign-ins from places 500 km apart or less are not compared.')).toBeInTheDocument();
  });

  it('shows the limits and lets Test start only after a trial of these settings', async () => {
    at('?type=impossible_travel');
    render(Page);
    await waitFor(() => expect(screen.getByText(/signs in only at night/)).toBeInTheDocument());
    const startButton = screen.getByRole('button', { name: 'Start in Test' });
    expect(startButton).toBeDisabled();

    await fireEvent.click(await screen.findByRole('button', { name: /Add SSH sign-ins/ }));
    expect(startButton).toBeDisabled();
    await fireEvent.click(screen.getByRole('button', { name: 'Try on the last 30 days' }));
    await waitFor(() => expect(startButton).not.toBeDisabled());

    await fireEvent.click(startButton);
    await waitFor(() => expect(h.create).toHaveBeenCalled());
    const [org, type, input, state] = h.create.mock.calls[0];
    expect([org, type, state]).toEqual(['org-1', 'impossible_travel', 'test']);
    expect(input).toMatchObject({ opensIncident: true, severity: 'high', projectId: null });
  });

  it('creates nothing before a kind is chosen', () => {
    at('');
    render(Page);
    expect(screen.queryByRole('button', { name: 'Start in Test' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('radio')).toHaveLength(2);
  });

  it('chooses a service only after trying it, and recommends the steady ones', async () => {
    at('?type=log_volume');
    h.services.mockResolvedValue({
      previewBatch: 25,
      services: [
        { projectId: 'p1', projectName: 'Shop', service: 'api' },
        { projectId: 'p1', projectName: 'Shop', service: 'cron' },
      ],
    });
    const result = (service: string, reason: string, alerts: number) => ({
      projectId: 'p1',
      service,
      historyDays: 30,
      enough: true,
      alerts,
      episodes: [],
      recommended: reason === 'steady',
      reason,
      silence: 'told',
    });
    h.preview.mockResolvedValue({ services: [result('api', 'steady', 0), result('cron', 'too_irregular', 9)], remaining: 0 });
    render(Page);
    const api = await screen.findByRole('checkbox', { name: 'Watch api of Shop' });
    expect(api).toBeDisabled();
    await fireEvent.click(screen.getByRole('button', { name: /Try the next 2/ }));
    await waitFor(() => expect(screen.getByText(/would have given 9 alerts in 30 days/)).toBeInTheDocument());
    await fireEvent.click(screen.getByRole('button', { name: 'Choose the 1 recommended' }));
    expect(api).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('checkbox', { name: 'Watch cron of Shop' })).toHaveAttribute('aria-checked', 'false');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start in Test' })).not.toBeDisabled());
  });

  it('says which services have a rate of change alert, and offers a heartbeat for part time ones', async () => {
    h.services.mockResolvedValue({
      previewBatch: 25,
      services: [
        { projectId: 'p1', projectName: 'Shop', service: 'api' },
        { projectId: 'p1', projectName: 'Shop', service: 'cron' },
      ],
    });
    h.getAlertRules.mockResolvedValue({
      alertRules: [
        { id: 'a1', name: 'API spike', enabled: true, alertType: 'rate_of_change', projectId: 'p1', service: 'api' },
        { id: 'a2', name: 'Plain threshold', enabled: true, alertType: 'threshold', projectId: null, service: null },
      ],
    });
    const base = { projectId: 'p1', historyDays: 30, enough: true, alerts: 0, episodes: [], recommended: true, reason: 'steady' };
    h.preview.mockResolvedValue({
      services: [{ ...base, service: 'api', silence: 'told' }, { ...base, service: 'cron', silence: 'not_told' }],
      remaining: 0,
    });
    at('?type=log_volume');
    render(Page);
    expect(await screen.findByText(/already has a "rate of change" alert \(API spike\)/)).toBeInTheDocument();
    expect(h.getAlertRules).toHaveBeenCalledWith('org-1', { enabledOnly: true });
    expect(screen.queryByRole('link', { name: /log heartbeat monitor/ })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Try the next 2 on their past' }));
    const link = await screen.findByRole('link', { name: 'Create a log heartbeat monitor for cron' });
    expect(link.getAttribute('href')).toBe('/dashboard/uptime?create=1&type=log_heartbeat&service=cron&project=p1');
    expect(screen.queryByRole('link', { name: 'Create a log heartbeat monitor for api' })).toBeNull();
  });

  it('shows the two refusals of the server where the person pressed', async () => {
    at('?type=log_volume');
    h.services.mockResolvedValue({ previewBatch: 25, services: [{ projectId: 'p1', projectName: 'Shop', service: 'api' }] });
    h.preview.mockRejectedValueOnce(new Error('A preview is already running, wait for it'));
    h.create.mockRejectedValue(new Error('An organization can have at most 20 detectors'));
    render(Page);
    await fireEvent.click(await screen.findByRole('button', { name: /Try the next 1/ }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('already running'));
    // Trying again works.
    h.preview.mockResolvedValue({
      services: [{ projectId: 'p1', service: 'api', historyDays: 30, enough: true, alerts: 0, episodes: [], recommended: true, reason: 'steady', silence: 'told' }],
      remaining: 0,
    });
    await fireEvent.click(screen.getByRole('button', { name: /Try the next 1/ }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Choose the 1 recommended' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Start in Test' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('at most 20 detectors'));
  });

  it('refuses members', () => {
    as('member');
    at('?type=log_volume');
    render(Page);
    expect(screen.getByRole('alert')).toHaveTextContent('Only owners and admins');
  });
});
