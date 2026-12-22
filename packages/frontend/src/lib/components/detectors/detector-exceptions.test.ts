import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ listExceptions: vi.fn(), createException: vi.fn(), deleteException: vi.fn() }));
vi.mock('$lib/api/sigma', () => ({ sigmaAPI: h }));
vi.mock('$lib/api/sigma-tuning', () => ({ exceptionListAPI: {} }));

import DetectorExceptions from './DetectorExceptions.svelte';

const detector = { id: 'd1', type: 'log_volume', name: 'Volume', projectId: null } as never;

beforeEach(() => {
  localStorage.clear();
  Object.values(h).forEach((m) => m.mockReset());
  h.createException.mockResolvedValue({});
  h.listExceptions.mockResolvedValue({
    exceptions: [
      {
        id: 'e1',
        conditions: [{ field: 'service', operator: 'equals', values: ['batch'] }],
        reason: 'nightly job',
        expiresAt: '2020-01-01T00:00:00Z',
        hitCount: 4,
      },
    ],
  });
});

describe('detector exceptions', () => {
  it('lists them with their expiry and adds one without sending on other buttons', async () => {
    render(DetectorExceptions, { organizationId: 'org-1', detector, canManage: true });
    await waitFor(() => expect(screen.getByText(/^Ignores service batch/)).toBeInTheDocument());
    expect(screen.getByText(/^Ignores service batch, expired/)).toBeInTheDocument();
    expect(screen.getByText('nightly job · Held back 4 times')).toBeInTheDocument();
    expect(h.listExceptions).toHaveBeenCalledWith('d1', 'org-1');

    await fireEvent.click(screen.getByRole('button', { name: 'Add exception' }));
    const form = screen.getByRole('form', { name: 'New exception' });
    const save = within(form).getByRole('button', { name: 'Save exception' });
    expect(save).toBeDisabled();
    await fireEvent.input(within(form).getByLabelText(/New value/), { target: { value: 'cron' } });
    await fireEvent.click(within(form).getByRole('button', { name: 'Add' }));
    expect(h.createException).not.toHaveBeenCalled();
    await fireEvent.click(save);
    await waitFor(() =>
      expect(h.createException).toHaveBeenCalledWith('d1', 'org-1', {
        conditions: [{ field: 'service', operator: 'equals', values: ['cron'] }],
        expiresAt: expect.any(String),
      }),
    );
    expect(Math.round((Date.parse(h.createException.mock.calls[0][2].expiresAt) - Date.now()) / 86_400_000)).toBe(30);
  });

  it('is read only for members', async () => {
    render(DetectorExceptions, { organizationId: 'org-1', detector, canManage: false });
    await waitFor(() => expect(screen.getByText(/^Ignores service batch/)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /Add|Actions for/ })).not.toBeInTheDocument();
  });
});
