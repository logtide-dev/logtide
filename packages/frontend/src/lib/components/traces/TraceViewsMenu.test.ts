import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';

const api = vi.hoisted(() => ({
  listViews: vi.fn(),
  createView: vi.fn(),
  updateView: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('$lib/api/saved-searches', () => ({ savedSearchesAPI: api }));

import TraceViewsMenu from './TraceViewsMenu.svelte';
import { toastStore } from '$lib/stores/toast';
import type { SavedTraceView, TraceViewState } from '$lib/api/saved-searches';

const CURRENT: TraceViewState = { services: ['checkout'], status: 'errors', sortBy: 'duration', range: '24h' };

function view(overrides: Partial<SavedTraceView>): SavedTraceView {
  return {
    id: 'v1',
    organizationId: 'org-1',
    createdBy: 'u1',
    createdByName: 'Ada',
    name: 'Slow checkout',
    visibility: 'organization',
    kind: 'traces',
    state: { services: ['checkout'], range: '24h' },
    canEdit: true,
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:00:00.000Z',
    ...overrides,
  };
}

const MINE = view({});
const MINE_PRIVATE = view({ id: 'v2', name: 'Errors only', visibility: 'private', state: { status: 'errors' } });
const THEIRS = view({ id: 'v3', name: 'Payments', createdBy: 'u2', createdByName: 'Grace', canEdit: false });
const SAME_AS_PAGE = view({ id: 'v4', name: 'Same as page', state: CURRENT });
const TWO = view({ id: 'v5', name: 'Two services', state: { services: ['checkout', 'cart'] } });
const ALL = [THEIRS, MINE, MINE_PRIVATE, SAME_AS_PAGE, TWO];

function setup(props: Partial<{ openViewId: string | null; currentState: TraceViewState }> = {}) {
  const onOpen = vi.fn();
  const onSaved = vi.fn();
  const onDeleted = vi.fn();
  const onDiscard = vi.fn();
  const utils = render(TraceViewsMenu, {
    props: {
      organizationId: 'org-1',
      currentUserId: 'u1',
      currentState: props.currentState ?? CURRENT,
      openViewId: props.openViewId ?? null,
      onOpen,
      onSaved,
      onDeleted,
      onDiscard,
    },
  });
  return { ...utils, onOpen, onSaved, onDeleted, onDiscard };
}

async function openMenu() {
  await fireEvent.click(screen.getByRole('button', { name: /Saved views/ }));
  await tick();
  await screen.findByRole('region', { name: 'Your views' });
}

let successSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  api.listViews.mockReset().mockResolvedValue(ALL);
  api.createView.mockReset();
  api.updateView.mockReset();
  api.remove.mockReset();
  successSpy = vi.spyOn(toastStore, 'success').mockImplementation(() => {});
  errorSpy = vi.spyOn(toastStore, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('TraceViewsMenu', () => {
  it('lists my views first, then the organization ones', async () => {
    setup();
    await openMenu();
    const mine = screen.getByRole('region', { name: 'Your views' });
    const org = screen.getByRole('region', { name: 'Organization' });
    expect(api.listViews).toHaveBeenCalledWith('org-1');
    expect(within(mine).getByRole('button', { name: /^Slow checkout/ })).toBeInTheDocument();
    expect(within(mine).getByRole('button', { name: /^Errors only/ })).toBeInTheDocument();
    expect(within(org).getByRole('button', { name: /^Payments/ })).toHaveTextContent('Grace');
    expect(mine.compareDocumentPosition(org) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('opens a view', async () => {
    const { onOpen } = setup();
    await openMenu();
    await fireEvent.click(screen.getByRole('button', { name: /^Payments/ }));
    expect(onOpen).toHaveBeenCalledWith(THEIRS);
  });

  it('saves the current page state as a new view', async () => {
    const created = view({ id: 'v9', name: 'Fresh', state: CURRENT });
    api.createView.mockResolvedValue(created);
    const { onSaved } = setup();
    await openMenu();
    await fireEvent.click(screen.getByRole('button', { name: 'Save current view' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Save view' })).toBeInTheDocument();
    await fireEvent.input(within(dialog).getByLabelText('Name'), { target: { value: 'Fresh' } });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(created));
    expect(api.createView).toHaveBeenCalledWith('org-1', { name: 'Fresh', visibility: 'private', state: CURRENT });
    expect(successSpy).toHaveBeenCalledWith('View saved');
  });

  it('shows the message of a capability error on create', async () => {
    api.createView.mockRejectedValue(new Error('Your plan allows 10 saved searches'));
    const { onSaved } = setup();
    await openMenu();
    await fireEvent.click(screen.getByRole('button', { name: 'Save current view' }));
    const dialog = await screen.findByRole('dialog');
    await fireEvent.input(within(dialog).getByLabelText('Name'), { target: { value: 'One more' } });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith('Your plan allows 10 saved searches'));
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('shows the Edited marker with Update, Save as new and Discard when the page differs', async () => {
    api.updateView.mockResolvedValue(view({ state: CURRENT }));
    const { onSaved, onDiscard } = setup({ openViewId: 'v1' });
    await waitFor(() => expect(api.listViews).toHaveBeenCalled());
    expect(await screen.findByText('Edited')).toBeInTheDocument();
    await openMenu();
    await fireEvent.click(screen.getByRole('button', { name: 'Update "Slow checkout"' }));
    await waitFor(() => expect(api.updateView).toHaveBeenCalledWith('v1', 'org-1', { state: CURRENT }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(successSpy).toHaveBeenCalledWith('View updated');

    await openMenu();
    await fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });

  it('Save as new creates a view from the page state', async () => {
    const created = view({ id: 'v9', name: 'Copy', state: CURRENT });
    api.createView.mockResolvedValue(created);
    const { onSaved } = setup({ openViewId: 'v1' });
    await screen.findByText('Edited');
    await openMenu();
    await fireEvent.click(screen.getByRole('button', { name: 'Save as new' }));
    const dialog = await screen.findByRole('dialog');
    await fireEvent.input(within(dialog).getByLabelText('Name'), { target: { value: 'Copy' } });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.createView).toHaveBeenCalledWith('org-1', { name: 'Copy', visibility: 'private', state: CURRENT }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(created));
  });

  it('shows no marker for an unedited view', async () => {
    setup({ openViewId: 'v4' });
    await waitFor(() => expect(api.listViews).toHaveBeenCalled());
    await tick();
    expect(screen.queryByText('Edited')).toBeNull();
    await openMenu();
    expect(screen.queryByRole('button', { name: /^Update/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Discard changes' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save as new' })).toBeNull();
  });

  it('is not edited with two services saved, edited once one is removed', async () => {
    const utils = setup({ openViewId: 'v5', currentState: { services: ['cart', 'checkout'] } });
    await waitFor(() => expect(api.listViews).toHaveBeenCalled());
    await tick();
    expect(screen.queryByText('Edited')).toBeNull();
    await utils.rerender({ currentState: { services: ['cart'] } });
    expect(await screen.findByText('Edited')).toBeInTheDocument();
  });

  it('hides Update for a view the user cannot edit', async () => {
    setup({ openViewId: 'v3' });
    expect(await screen.findByText('Edited')).toBeInTheDocument();
    await openMenu();
    expect(screen.queryByRole('button', { name: /^Update/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Save as new' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Discard changes' })).toBeInTheDocument();
  });

  it('treats a view id that no longer exists as no view', async () => {
    const { onDiscard } = setup({ openViewId: 'gone' });
    await waitFor(() => expect(onDiscard).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Edited')).toBeNull();
  });

  it('does not discard while the list is still loading or failed', async () => {
    api.listViews.mockRejectedValue(new Error('boom'));
    const { onDiscard } = setup({ openViewId: 'v1' });
    await waitFor(() => expect(api.listViews).toHaveBeenCalled());
    await tick();
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it('deletes after confirmation', async () => {
    api.remove.mockResolvedValue(undefined);
    const { onDeleted } = setup();
    await openMenu();
    await fireEvent.click(screen.getByRole('button', { name: 'Delete Slow checkout' }));
    const confirm = await screen.findByRole('alertdialog');
    expect(api.remove).not.toHaveBeenCalled();
    await fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('v1', 'org-1'));
    expect(onDeleted).toHaveBeenCalledWith('v1');
    expect(successSpy).toHaveBeenCalledWith('View deleted');
  });

  it('renames a view', async () => {
    api.updateView.mockResolvedValue(view({ name: 'Renamed' }));
    setup();
    await openMenu();
    await fireEvent.click(screen.getByRole('button', { name: 'Rename Slow checkout' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Rename view' })).toBeInTheDocument();
    await fireEvent.input(within(dialog).getByLabelText('Name'), { target: { value: 'Renamed' } });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Rename' }));
    await waitFor(() => expect(api.updateView).toHaveBeenCalledWith('v1', 'org-1', { name: 'Renamed', visibility: 'organization' }));
  });
});
