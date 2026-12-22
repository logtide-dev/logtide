import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  list: vi.fn(),
  update: vi.fn(),
  deleteException: vi.fn(),
  createException: vi.fn(),
  successWithAction: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/api/sigma-tuning', () => ({ exceptionListAPI: { list: h.list, update: h.update } }));
vi.mock('$lib/api/sigma', () => ({
  sigmaAPI: { deleteException: h.deleteException, createException: h.createException },
}));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: vi.fn(), successWithAction: h.successWithAction, error: vi.fn() },
}));

import Page from './+page.svelte';
import { page } from '$app/state';
import { organizationStore } from '$lib/stores/organization';

const exception = (id: string, over: Record<string, unknown> = {}) => ({
  id, ruleId: `rule-${id}`, ruleTitle: `Rule ${id}`,
  conditions: [{ field: 'entity.ip', operator: 'cidr', values: ['10.0.0.0/8'] }],
  reason: 'office', expiresAt: null, hitCount: 3, lastHitAt: null, createdByName: 'Ann',
  createdAt: '2026-12-01T00:00:00.000Z', ...over,
});

beforeEach(() => {
  localStorage.clear();
  Object.values(h).forEach((m) => m.mockReset());
  h.list.mockResolvedValue({
    exceptions: [exception('a'), exception('b', { expiresAt: '2020-01-01T00:00:00.000Z' })],
    total: 2,
  });
  h.deleteException.mockResolvedValue({ success: true });
  h.createException.mockResolvedValue({ exception: {} });
  h.update.mockResolvedValue(undefined);
  organizationStore.setCurrentOrganization({
    id: 'org-1', name: 'Acme', slug: 'acme', ownerId: 'u', role: 'admin',
    retentionDays: 90, createdAt: new Date(), updatedAt: new Date(),
  });
  (page as { url: URL }).url = new URL('http://localhost/dashboard/security/exceptions');
});

describe('exceptions page', () => {
  it('lists the exceptions of every rule', async () => {
    render(Page);
    expect((await screen.findAllByText('entity.ip is in range 10.0.0.0/8')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Expired').length).toBeGreaterThan(0);
  });

  it('deletes many, says how many and puts back the ones that can be', async () => {
    render(Page);
    await fireEvent.click((await screen.findAllByRole('checkbox', { name: 'Select all rows' }))[0]);
    await fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText(/Delete 2 exceptions\?/)).toBeInTheDocument();
    await fireEvent.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);

    await waitFor(() => expect(h.successWithAction).toHaveBeenCalled());
    expect(h.deleteException).toHaveBeenCalledTimes(2);
    h.successWithAction.mock.calls[0][1].onClick();
    await waitFor(() => expect(h.createException).toHaveBeenCalledTimes(1));
    expect(h.createException.mock.calls[0][0]).toBe('rule-a');
  });

  it('sends only what an edit changed', async () => {
    render(Page);
    await fireEvent.click((await screen.findAllByRole('button', { name: /Edit exception of Rule b/ }))[0]);
    await fireEvent.input(await screen.findByLabelText('Reason'), { target: { value: 'vpn' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(h.update).toHaveBeenCalledWith('b', 'org-1', { reason: 'vpn' }));
  });
});
