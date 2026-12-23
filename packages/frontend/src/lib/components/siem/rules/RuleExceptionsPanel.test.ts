import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/svelte';
import type { SigmaException } from '@logtide/shared';

const listExceptions = vi.hoisted(() => vi.fn());
const deleteException = vi.hoisted(() => vi.fn());
const createException = vi.hoisted(() => vi.fn());

vi.mock('$lib/api/sigma', () => ({
  sigmaAPI: { listExceptions, deleteException, createException },
}));
const update = vi.hoisted(() => vi.fn());
vi.mock('$lib/api/sigma-tuning', () => ({ exceptionListAPI: { update } }));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

import RuleExceptionsPanel from './RuleExceptionsPanel.svelte';

function exception(over: Partial<SigmaException> = {}): SigmaException {
  return {
    id: 'ex-1',
    ruleId: 'rule-1',
    sourceKind: 'sigma',
    conditions: [{ field: 'service', operator: 'equals', values: ['billing'] }],
    reason: 'Known batch job',
    expiresAt: null,
    hitCount: 1500,
    lastHitAt: null,
    createdBy: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    ...over,
  };
}

const props = { organizationId: 'org-1', ruleId: 'rule-1', ruleTitle: 'Suspicious login' };

beforeEach(() => {
  listExceptions.mockReset();
  deleteException.mockReset();
  createException.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('RuleExceptionsPanel', () => {
  it('has a row for each, with its value, how long it holds and what it held back', async () => {
    listExceptions.mockResolvedValue({
      exceptions: [
        exception(),
        exception({
          id: 'ex-2',
          hitCount: 7,
          conditions: [{ field: 'level', operator: 'in', values: ['debug', 'info'] }],
          expiresAt: '2020-01-01T00:00:00.000Z',
        }),
      ],
    });
    render(RuleExceptionsPanel, props);
    const rows = within(await screen.findByRole('list', { name: 'Exceptions of this rule' })).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Ignores service billing, for good');
    expect(rows[1]).toHaveTextContent('Ignores level debug or info, ended');
    expect(screen.getAllByText('Expired')).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('held back 1,500 matches');
  });

  it('a member reads exceptions without add or delete', async () => {
    listExceptions.mockResolvedValue({ exceptions: [exception()] });
    render(RuleExceptionsPanel, { ...props, canManage: false });
    await screen.findByText(/Known batch job/);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('takes no room with no exceptions', async () => {
    listExceptions.mockResolvedValue({ exceptions: [] });
    const { container } = render(RuleExceptionsPanel, props);
    await waitFor(() => expect(listExceptions).toHaveBeenCalled());
    expect(screen.queryByRole('list')).toBeNull();
    expect(container).toHaveTextContent('');
  });

  it('changes one from its row', async () => {
    listExceptions.mockResolvedValue({ exceptions: [exception()] });
    update.mockResolvedValue(undefined);
    render(RuleExceptionsPanel, props);
    await fireEvent.click(await screen.findByRole('button', { name: 'Edit exception: Ignores service billing' }));
    const dialog = await screen.findByRole('dialog');
    await fireEvent.input(within(dialog).getByLabelText('Reason'), { target: { value: 'Nightly job' } });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(update).toHaveBeenCalledWith('ex-1', 'org-1', { reason: 'Nightly job' }));
    await waitFor(() => expect(listExceptions).toHaveBeenCalledTimes(2));
  });

  it('shows ten and the rest on request', async () => {
    listExceptions.mockResolvedValue({ exceptions: Array.from({ length: 12 }, (_, i) => exception({ id: `e${i}` })) });
    render(RuleExceptionsPanel, props);
    await fireEvent.click(await screen.findByRole('button', { name: 'Show all 12 exceptions' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(12);
  });

  it('delete asks for confirmation before calling deleteException', async () => {
    listExceptions.mockResolvedValue({ exceptions: [exception()] });
    deleteException.mockResolvedValue({ success: true });
    render(RuleExceptionsPanel, props);
    await fireEvent.click(await screen.findByRole('button', { name: 'Delete exception: Ignores service billing' }));
    expect(deleteException).not.toHaveBeenCalled();
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toBeInTheDocument();
    const confirm = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Delete exception',
    ) as HTMLButtonElement;
    await fireEvent.click(confirm);
    await waitFor(() => expect(deleteException).toHaveBeenCalledWith('rule-1', 'ex-1', 'org-1'));
  });
});
