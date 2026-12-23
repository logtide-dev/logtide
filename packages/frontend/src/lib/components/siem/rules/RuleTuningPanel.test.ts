import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ setOverride: vi.fn() }));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/api/sigma-tuning', () => ({ sigmaTuningAPI: h }));
vi.mock('$lib/api/projects', () => ({
  projectsAPI: { getProjects: async () => ({ projects: [{ id: 'p1', name: 'Web' }] }) },
}));
vi.mock('$lib/stores/toast', () => ({ toastStore: { success: vi.fn(), error: vi.fn() } }));

import RuleTuningPanel from './RuleTuningPanel.svelte';

const override = {
  level: 'low' as const, projectIds: null, notes: 'noisy', emailRecipients: null, channelIds: null,
  sourceLevel: 'medium' as const, sourceLevelChanged: true, updatedAt: '2026-10-01T00:00:00.000Z', updatedBy: null,
};
const rule = {
  id: 'r1', title: 'Scanner', source: 'sigmahq', level: 'low', emailRecipients: [],
  override, original: { level: 'high', emailRecipients: [], projectId: null },
} as any;

beforeEach(() => {
  Object.values(h).forEach((m) => m.mockReset());
  h.setOverride.mockResolvedValue({ rule });
});

describe('RuleTuningPanel', () => {
  it('saves the values and leaves the rest to the source', async () => {
    const onChanged = vi.fn();
    render(RuleTuningPanel, { rule, organizationId: 'org-1', onChanged, onCancel: vi.fn() });
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(h.setOverride).toHaveBeenCalledWith('r1', 'org-1', {
      level: 'low', projectIds: null, notes: 'noisy', emailRecipients: null, channelIds: null,
    });
  });

  it('can be left without saving', async () => {
    const onCancel = vi.fn();
    render(RuleTuningPanel, { rule, organizationId: 'org-1', onChanged: vi.fn(), onCancel });
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalled();
    expect(h.setOverride).not.toHaveBeenCalled();
  });
});
