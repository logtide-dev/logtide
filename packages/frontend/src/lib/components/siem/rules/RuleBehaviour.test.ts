import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ setOverride: vi.fn(), resetOverride: vi.fn(), updateRule: vi.fn(), channels: vi.fn(), preview: vi.fn() }));

vi.mock('$app/navigation', () => ({ goto: vi.fn(), beforeNavigate: vi.fn() }));
vi.mock('$lib/api/sigma-tuning', () => ({ sigmaTuningAPI: h, exceptionListAPI: { update: vi.fn() } }));
vi.mock('$lib/api/sigma', () => ({ sigmaAPI: { listExceptions: async () => ({ exceptions: [] }), updateRule: h.updateRule } }));
vi.mock('$lib/api/notification-routing', () => ({ notificationRoutingAPI: { preview: h.preview } }));
vi.mock('$lib/api/notification-channels', () => ({ notificationChannelsAPI: { getSigmaRuleChannels: h.channels } }));
vi.mock('$lib/components/notification-channels', async () => ({
  ChannelSelector: (await import('../../../../test-stubs/ChannelSelectorStub.svelte')).default,
}));
vi.mock('$lib/stores/toast', () => ({ toastStore: { success: vi.fn(), error: vi.fn() } }));

import RuleBehaviour from './RuleBehaviour.svelte';
import RuleEditSheet from './RuleEditSheet.svelte';
import { organizationStore } from '$lib/stores/organization';

const override = {
  level: 'low' as const, projectIds: ['p1'], notes: 'noisy', emailRecipients: ['soc@example.com'], channelIds: null,
  sourceLevel: 'medium' as const, sourceLevelChanged: true, updatedAt: '2026-10-01T00:00:00.000Z', updatedBy: null,
};
const rule = {
  id: 'r1', title: 'Scanner', source: 'sigmahq', level: 'low', state: 'production', supported: true, editable: false, exceptionCount: 0,
  projectId: null, emailRecipients: ['soc@example.com'], override, original: { level: 'high', emailRecipients: [], projectId: null },
  notices: { cooldownSeconds: null, held: 12, lastHeldAt: null, lastSentAt: null },
} as any;
const custom = { ...rule, source: 'custom', editable: true, override: null, original: null, emailRecipients: null };

beforeEach(() => {
  localStorage.clear();
  organizationStore.setCurrentOrganization({ id: 'org-1', name: 'Acme', slug: 'acme', role: 'owner' } as never);
  Object.values(h).forEach((m) => m.mockReset());
  h.setOverride.mockResolvedValue({ rule });
  h.updateRule.mockResolvedValue({});
  h.channels.mockResolvedValue([]);
  h.preview.mockResolvedValue({ destinations: [], fallback: { kind: 'owners' } });
  h.resetOverride.mockResolvedValue({ rule: { ...rule, override: null } });
});

describe('how a rule behaves', () => {
  const props = (over = {}) => ({
    rule, organizationId: 'org-1', canManage: true, channelIds: [], projects: 'Web', exceptionsVersion: 0,
    onEdit: vi.fn(), onConverted: vi.fn(), ...over,
  });

  it('shows members every value and nothing to change it with', async () => {
    render(RuleBehaviour, props({ canManage: false }));
    expect(await screen.findByText(/Owners and admins by email, at most every 5 minutes\./)).toBeInTheDocument();
    expect(screen.getByText('Web.')).toBeInTheDocument();
    expect(screen.getByText('noisy')).toBeInTheDocument();
    expect(screen.getByText('Email recipients: soc@example.com')).toBeInTheDocument();
    expect(screen.getByText('None: everything it finds counts.')).toBeInTheDocument();
    expect(screen.getByText(/held back since the last one/)).toHaveTextContent('12 notices');
    expect(screen.getByText('Only owners and admins can change a rule.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says when the source changed the severity, and that a rule in test tells nobody yet', async () => {
    render(RuleBehaviour, props({ rule: { ...rule, state: 'test' } }));
    expect(screen.getByText(/The source changed the severity/)).toHaveTextContent('High');
    expect(await screen.findByText(/once it is in Production/)).toBeInTheDocument();
  });

  it('is changed in one place', async () => {
    const onEdit = vi.fn();
    render(RuleBehaviour, props({ onEdit }));
    expect(screen.getAllByRole('button')).toHaveLength(1);
    await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(onEdit).toHaveBeenCalled();
  });
});

describe('the side panel of a rule', () => {
  const props = (over = {}) => ({
    open: true, rule, organizationId: 'org-1', projects: [{ id: 'p1', name: 'Web' }],
    onSaved: vi.fn(), onProduction: vi.fn(), onEditYaml: vi.fn(), ...over,
  });
  const saveButton = () => screen.getByRole('button', { name: 'Save changes' });

  it('saves the values of a synced rule and leaves the rest to the source', async () => {
    const onSaved = vi.fn();
    render(RuleEditSheet, props({ onSaved }));
    const panel = await screen.findByRole('dialog', { name: 'How it behaves' });
    expect(saveButton()).toBeDisabled();
    await fireEvent.input(within(panel).getByLabelText('Notes'), { target: { value: 'very noisy' } });
    await fireEvent.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(h.setOverride).toHaveBeenCalledWith('r1', 'org-1', {
      level: 'low', projectIds: ['p1'], notes: 'very noisy', emailRecipients: ['soc@example.com'], channelIds: null,
    });
    expect(h.updateRule).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('asks before it closes over unsaved changes', async () => {
    render(RuleEditSheet, props());
    await fireEvent.input(await screen.findByLabelText('Notes'), { target: { value: 'typed' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    const ask = await screen.findByRole('alertdialog');
    expect(screen.getByLabelText('Notes')).toHaveValue('typed');
    await fireEvent.click(within(ask).getByRole('button', { name: 'Leave and discard' }));
    await waitFor(() => expect(screen.queryByLabelText('Notes')).toBeNull());
    expect(h.setOverride).not.toHaveBeenCalled();
  });

  it('keeps what is typed when the page refreshes the rule', async () => {
    const view = render(RuleEditSheet, props());
    await fireEvent.input(await screen.findByLabelText('Notes'), { target: { value: 'typed' } });
    await view.rerender({ rule: { ...rule } });
    expect(screen.getByLabelText('Notes')).toHaveValue('typed');
  });

  it('starts a custom rule from its own channels and saves only what changed', async () => {
    h.channels.mockResolvedValue([{ id: 'ch-0' }]);
    render(RuleEditSheet, props({ rule: custom }));
    const selector = await screen.findByTestId('channel-selector');
    await waitFor(() => expect(selector).toHaveAttribute('data-selected', 'ch-0'));
    expect(saveButton()).toBeDisabled();
    await fireEvent.click(screen.getByRole('button', { name: 'Pick channel one' }));
    await fireEvent.click(saveButton());
    await waitFor(() => expect(h.updateRule).toHaveBeenCalledWith('r1', { organizationId: 'org-1', channelIds: ['ch-0', 'ch-1'] }));
    expect(h.setOverride).not.toHaveBeenCalled();
  });

  it('does not let channels be replaced that could not be read', async () => {
    h.channels.mockRejectedValue(new Error('no'));
    render(RuleEditSheet, props({ rule: custom }));
    expect(await screen.findByText(/could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByTestId('channel-selector')).toBeNull();
  });

  it('stays open with the reason when a save is refused', async () => {
    h.setOverride.mockRejectedValue(new Error('Project not found'));
    render(RuleEditSheet, props());
    await fireEvent.input(await screen.findByLabelText('Notes'), { target: { value: 'typed' } });
    await fireEvent.click(saveButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('Project not found');
    expect(screen.getByLabelText('Notes')).toHaveValue('typed');
  });

  it('asks before going back to the original', async () => {
    render(RuleEditSheet, props());
    await fireEvent.click(await screen.findByRole('button', { name: 'Reset to original' }));
    expect(h.resetOverride).not.toHaveBeenCalled();
    await fireEvent.click(await screen.findByRole('button', { name: 'Reset rule' }));
    await waitFor(() => expect(h.resetOverride).toHaveBeenCalledWith('r1', 'org-1'));
  });

  it('sends the owner of a custom rule to its text for the severity', async () => {
    const onEditYaml = vi.fn();
    render(RuleEditSheet, props({ rule: custom, onEditYaml }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Edit YAML' }));
    expect(onEditYaml).toHaveBeenCalled();
  });
});
