import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const api = vi.hoisted(() => ({
  getErrorGroupIssue: vi.fn(),
  getIssueDraft: vi.fn(),
  createErrorGroupIssue: vi.fn(),
  linkErrorGroupIssue: vi.fn(),
  unlinkErrorGroupIssue: vi.fn(),
}));
vi.mock('$lib/api/error-issues', () => api);
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import IssuePanel from './IssuePanel.svelte';

const destination = {
  integrationId: 'i1',
  integrationName: 'Code',
  provider: 'github',
  destinationId: 'acme/shop',
  name: 'acme/shop',
  issueTypeId: null,
  issueTypeName: null,
  labels: ['bug'],
  isPublic: true,
  needsReconnect: false,
};
const linked = { state: 'linked', provider: 'github', destinationName: 'acme/shop', key: '#7', url: 'https://github.com/acme/shop/issues/7', issueState: 'open' };
const unclear = { ...linked, state: 'needs_check', key: null, url: null, issueState: null, attempt: 'a1' };

const open = () => render(IssuePanel, { props: { groupId: 'g1', organizationId: 'o1' } });

describe('issue panel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getErrorGroupIssue.mockResolvedValue(null);
    api.getIssueDraft.mockResolvedValue({ destination, title: 'Boom', body: 'the text' });
  });

  it('shows where the issue will go, that the repository is public, and sends what is shown', async () => {
    api.createErrorGroupIssue.mockResolvedValue({ kind: 'created', issue: linked });
    open();
    await fireEvent.click(await screen.findByRole('button', { name: 'Create issue' }));
    expect(await screen.findByText('Public repository')).toBeInTheDocument();
    expect(screen.getByText('acme/shop')).toBeInTheDocument();
    expect(screen.getByText('Labels: bug')).toBeInTheDocument();
    expect(api.createErrorGroupIssue).not.toHaveBeenCalled();

    await fireEvent.input(screen.getByLabelText('Title'), { target: { value: 'My title' } });
    await fireEvent.click(screen.getAllByRole('button', { name: 'Create issue' }).at(-1)!);
    await waitFor(() => expect(screen.getByText('#7 Open')).toBeInTheDocument());
    expect(api.createErrorGroupIssue).toHaveBeenCalledExactlyOnceWith('g1', 'o1', {
      title: 'My title',
      body: 'the text',
      integrationId: 'i1',
      destinationId: 'acme/shop',
      labels: ['bug'],
      issueTypeId: null,
      isPublic: true,
      attempt: undefined,
    });
  });

  it('after an unclear outcome warns, and tries again only when asked', async () => {
    api.getErrorGroupIssue.mockResolvedValue(unclear);
    api.createErrorGroupIssue.mockResolvedValue({ kind: 'created', issue: linked });
    open();
    expect(await screen.findByText(/not known whether the issue was created in acme\/shop/)).toBeInTheDocument();
    expect(api.createErrorGroupIssue).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('Public repository');
    expect(screen.getByText(/earlier attempt may have created this issue/)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Create issue' }));
    await waitFor(() => expect(api.createErrorGroupIssue).toHaveBeenCalledTimes(1));
    expect(api.createErrorGroupIssue.mock.calls[0][2].attempt).toBe('a1');
  });

  it('after no answer from LogTide does not let the same dialog send again', async () => {
    api.createErrorGroupIssue.mockRejectedValue(new Error('Failed to fetch'));
    open();
    await fireEvent.click(await screen.findByRole('button', { name: 'Create issue' }));
    await screen.findByText('Public repository');
    api.getErrorGroupIssue.mockResolvedValue(unclear);
    await fireEvent.click(screen.getAllByRole('button', { name: 'Create issue' }).at(-1)!);
    expect(await screen.findByText(/not known whether the issue was created. Close this/)).toBeInTheDocument();
    const again = screen.getAllByRole('button', { name: 'Create issue' }).at(-1)!;
    expect(again).toBeDisabled();
    await fireEvent.click(again);
    expect(api.createErrorGroupIssue).toHaveBeenCalledTimes(1);
  });

  it('keeps the link on screen when LogTide could not save the issue', async () => {
    api.createErrorGroupIssue.mockResolvedValue({
      kind: 'unsaved',
      issue: { ...linked, state: 'needs_check' },
      error: `Link it by pasting ${linked.url}`,
    });
    open();
    await fireEvent.click(await screen.findByRole('button', { name: 'Create issue' }));
    await screen.findByText('Public repository');
    await fireEvent.click(screen.getAllByRole('button', { name: 'Create issue' }).at(-1)!);
    expect(await screen.findByText(`Link it by pasting ${linked.url}`)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: linked.url })).toHaveAttribute('href', linked.url);
    expect(screen.getAllByRole('button', { name: 'Create issue' }).at(-1)!).toBeDisabled();
  });

  it('links an issue by its link', async () => {
    api.linkErrorGroupIssue.mockResolvedValue(linked);
    open();
    await fireEvent.click(await screen.findByRole('button', { name: 'Link existing' }));
    await fireEvent.input(screen.getByLabelText('Link of the issue'), { target: { value: ` ${linked.url} ` } });
    await fireEvent.click(screen.getByRole('button', { name: 'Link' }));
    expect(api.linkErrorGroupIssue).toHaveBeenCalledWith('g1', 'o1', linked.url);
    expect(await screen.findByRole('link', { name: /Issue #7 Open/ })).toHaveAttribute('href', linked.url);
  });
});
