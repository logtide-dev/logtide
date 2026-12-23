import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ setOverride: vi.fn(), resetOverride: vi.fn() }));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/api/sigma-tuning', () => ({ sigmaTuningAPI: h, exceptionListAPI: { update: vi.fn() } }));
vi.mock('$lib/api/sigma', () => ({ sigmaAPI: { listExceptions: async () => ({ exceptions: [] }) } }));
vi.mock('$lib/api/projects', () => ({
  projectsAPI: { getProjects: async () => ({ projects: [{ id: 'p1', name: 'Web' }] }) },
}));
vi.mock('$lib/stores/toast', () => ({ toastStore: { success: vi.fn(), error: vi.fn() } }));

import RuleTuningCard from './RuleTuningCard.svelte';

const override = {
  level: 'low' as const, projectIds: ['p1'], notes: 'noisy', emailRecipients: ['soc@example.com'], channelIds: null,
  sourceLevel: 'medium' as const, sourceLevelChanged: true, updatedAt: '2026-10-01T00:00:00.000Z', updatedBy: null,
};
const rule = {
  id: 'r1', title: 'Scanner', source: 'sigmahq', level: 'low', state: 'production', supported: true, editable: false,
  projectId: null, emailRecipients: ['soc@example.com'], override, original: { level: 'high', emailRecipients: [], projectId: null },
} as any;
const props = (over: Record<string, unknown> = {}) => ({
  rule, organizationId: 'org-1', canManage: true, channelIds: [], exceptionsVersion: 0,
  onState: vi.fn(), onChanged: vi.fn(), onCooldown: vi.fn(), onEditYaml: vi.fn(), onEditDestinations: vi.fn(), onConverted: vi.fn(),
  ...over,
});

beforeEach(() => {
  Object.values(h).forEach((m) => m.mockReset());
  h.setOverride.mockResolvedValue({ rule });
  h.resetOverride.mockResolvedValue({ rule: { ...rule, override: null } });
});

describe('RuleTuningCard', () => {
  it('shows members every value and nothing to change it with', async () => {
    render(RuleTuningCard, props({ canManage: false }));
    expect(await screen.findByText('Web')).toBeInTheDocument();
    expect(screen.getByText('noisy')).toBeInTheDocument();
    expect(screen.getByText('Email recipients: soc@example.com')).toBeInTheDocument();
    expect(screen.getByText('Only owners and admins can change a rule.')).toBeInTheDocument();
    expect(await screen.findByText(/No exceptions/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says when the source changed the severity under the change made here', () => {
    render(RuleTuningCard, props());
    expect(screen.getByText(/The source changed the severity/)).toHaveTextContent('High');
  });

  it('changes the values of a synced rule in a dialog', async () => {
    const onChanged = vi.fn();
    render(RuleTuningCard, props({ onChanged }));
    await fireEvent.click(screen.getByRole('button', { name: 'Change values' }));
    const dialog = await screen.findByRole('dialog');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('asks before going back to the original', async () => {
    render(RuleTuningCard, props());
    await fireEvent.click(screen.getByRole('button', { name: 'Reset to original' }));
    expect(h.resetOverride).not.toHaveBeenCalled();
    await fireEvent.click(await screen.findByRole('button', { name: 'Reset rule' }));
    await waitFor(() => expect(h.resetOverride).toHaveBeenCalledWith('r1', 'org-1'));
  });

  it('sends the owner of a custom rule to its text for the severity', async () => {
    const onEditYaml = vi.fn();
    render(RuleTuningCard, props({ rule: { ...rule, source: 'custom', editable: true, override: null, original: null }, onEditYaml }));
    expect(screen.queryByRole('button', { name: 'Change values' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Edit YAML' }));
    expect(onEditYaml).toHaveBeenCalled();
  });
});
