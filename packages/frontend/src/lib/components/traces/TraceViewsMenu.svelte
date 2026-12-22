<script lang="ts">
  import Bookmark from '@lucide/svelte/icons/bookmark';
  import BookmarkPlus from '@lucide/svelte/icons/bookmark-plus';
  import Save from '@lucide/svelte/icons/save';
  import Copy from '@lucide/svelte/icons/copy';
  import Undo2 from '@lucide/svelte/icons/undo-2';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Users from '@lucide/svelte/icons/users';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import * as Popover from '$lib/components/ui/popover';
  import Button from '$lib/components/ui/button/button.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import SaveSearchDialog from '$lib/components/search/SaveSearchDialog.svelte';
  import { toastStore } from '$lib/stores/toast';
  import {
    savedSearchesAPI,
    type SavedTraceView,
    type SavedSearchVisibility,
    type TraceViewState,
  } from '$lib/api/saved-searches';
  import { isViewEdited } from './trace-view-model';

  interface Props {
    organizationId: string;
    currentUserId: string | null;
    /** The page state as a view would store it (`viewStateFromPage`). */
    currentState: TraceViewState;
    openViewId: string | null;
    onOpen: (view: SavedTraceView) => void;
    /** A view was created or the open one was updated with the current state. */
    onSaved: (view: SavedTraceView) => void;
    /** A view was deleted (the page drops `?view=` when it was the open one). */
    onDeleted?: (id: string) => void;
    /** Throw away the page changes (reload the open view), or the open view no longer exists. */
    onDiscard: () => void;
  }

  let {
    organizationId,
    currentUserId,
    currentState,
    openViewId,
    onOpen,
    onSaved,
    onDeleted,
    onDiscard,
  }: Props = $props();

  let menuOpen = $state(false);
  let views = $state<SavedTraceView[]>([]);
  let loading = $state(false);
  let loadError = $state(false);
  let loadedFor = $state<string | null>(null);
  let loadSeq = 0;

  let dialogOpen = $state(false);
  let dialogMode = $state<'create' | 'rename'>('create');
  let renameTarget = $state<SavedTraceView | null>(null);
  let busy = $state(false);

  let confirmOpen = $state(false);
  let deleteTarget = $state<SavedTraceView | null>(null);

  const isMine = (v: SavedTraceView) => currentUserId !== null && v.createdBy === currentUserId;
  const mine = $derived(views.filter(isMine));
  const others = $derived(views.filter((v) => !isMine(v)));
  const loaded = $derived(loadedFor === organizationId);
  const openView = $derived(openViewId ? (views.find((v) => v.id === openViewId) ?? null) : null);
  const edited = $derived(openView !== null && isViewEdited(openView.state, currentState));

  const errorMessage = (err: unknown, fallback: string) =>
    err instanceof Error && err.message ? err.message : fallback;

  async function load() {
    const seq = ++loadSeq;
    const org = organizationId;
    loading = true;
    loadError = false;
    try {
      const list = await savedSearchesAPI.listViews(org);
      if (seq !== loadSeq) return;
      views = list;
      loadedFor = org;
    } catch {
      if (seq !== loadSeq) return;
      loadError = true;
    } finally {
      if (seq === loadSeq) loading = false;
    }
  }

  // Another organization: forget the list.
  $effect(() => {
    if (loadedFor !== null && loadedFor !== organizationId) {
      loadSeq++;
      views = [];
      loadedFor = null;
      loadError = false;
      loading = false;
    }
  });

  // An open view needs the list to know its saved state, so it loads without waiting for the menu.
  $effect(() => {
    if (openViewId && organizationId && loadedFor !== organizationId && !loading && !loadError) void load();
  });

  // A view deleted elsewhere is no view: the page drops `?view=`.
  let discardedFor: string | null = null;
  $effect(() => {
    if (!openViewId) {
      discardedFor = null;
      return;
    }
    if (loaded && !loading && openView === null && discardedFor !== openViewId) {
      discardedFor = openViewId;
      onDiscard();
    }
  });

  function setMenuOpen(next: boolean) {
    menuOpen = next;
    if (next && !loaded && !loading) void load();
  }

  function open(view: SavedTraceView) {
    menuOpen = false;
    onOpen(view);
  }

  function startCreate() {
    menuOpen = false;
    dialogMode = 'create';
    renameTarget = null;
    dialogOpen = true;
  }

  function startRename(view: SavedTraceView) {
    menuOpen = false;
    dialogMode = 'rename';
    renameTarget = view;
    dialogOpen = true;
  }

  function startDelete(view: SavedTraceView) {
    menuOpen = false;
    deleteTarget = view;
    confirmOpen = true;
  }

  function discard() {
    menuOpen = false;
    onDiscard();
  }

  async function submitDialog(input: { name: string; visibility: SavedSearchVisibility }) {
    if (busy) return;
    busy = true;
    try {
      if (dialogMode === 'create') {
        const created = await savedSearchesAPI.createView(organizationId, {
          name: input.name,
          visibility: input.visibility,
          state: currentState,
        });
        toastStore.success('View saved');
        dialogOpen = false;
        onSaved(created);
      } else if (renameTarget) {
        const patch: { name: string; visibility?: SavedSearchVisibility } = { name: input.name };
        if (isMine(renameTarget)) patch.visibility = input.visibility;
        await savedSearchesAPI.updateView(renameTarget.id, organizationId, patch);
        toastStore.success('View renamed');
        dialogOpen = false;
      }
      void load();
    } catch (err) {
      // The server message carries capability denials ("plan allows N saved searches").
      toastStore.error(errorMessage(err, 'Could not save the view'));
    } finally {
      busy = false;
    }
  }

  async function updateOpen() {
    const target = openView;
    if (!target || !target.canEdit || busy) return;
    menuOpen = false;
    busy = true;
    try {
      const updated = await savedSearchesAPI.updateView(target.id, organizationId, { state: currentState });
      toastStore.success('View updated');
      onSaved(updated);
      void load();
    } catch (err) {
      toastStore.error(errorMessage(err, 'Could not update the view'));
    } finally {
      busy = false;
    }
  }

  async function confirmDelete() {
    const target = deleteTarget;
    if (!target) return;
    try {
      await savedSearchesAPI.remove(target.id, organizationId);
    } catch (err) {
      toastStore.error(errorMessage(err, 'Could not delete the view'));
      // keeps the confirmation open so the user can retry or cancel
      throw err;
    }
    toastStore.success('View deleted');
    onDeleted?.(target.id);
    void load();
  }
</script>

{#snippet row(view: SavedTraceView, showCreator: boolean)}
  <li class="group flex items-center gap-1">
    <button
      type="button"
      class="flex min-w-0 flex-1 flex-col rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none aria-[current=true]:bg-accent/60"
      aria-current={view.id === openViewId ? 'true' : undefined}
      title={view.name}
      onclick={() => open(view)}
    >
      <span class="flex min-w-0 items-center gap-1.5">
        <span class="truncate font-medium">{view.name}</span>
        {#if !showCreator && view.visibility === 'organization'}
          <span class="inline-flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground">
            <Users class="size-3" aria-hidden="true" />
            Shared
          </span>
        {/if}
      </span>
      {#if showCreator && view.createdByName}
        <span class="truncate text-xs text-muted-foreground">by {view.createdByName}</span>
      {/if}
    </button>
    {#if view.canEdit}
      <Button
        variant="ghost"
        size="icon"
        class="size-7 shrink-0"
        aria-label="Rename {view.name}"
        title="Rename"
        onclick={() => startRename(view)}
      >
        <Pencil class="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        class="size-7 shrink-0 text-muted-foreground hover:text-destructive-text"
        aria-label="Delete {view.name}"
        title="Delete"
        onclick={() => startDelete(view)}
      >
        <Trash2 class="size-3.5" />
      </Button>
    {/if}
  </li>
{/snippet}

<Popover.Root bind:open={() => menuOpen, setMenuOpen}>
  <Popover.Trigger>
    {#snippet child({ props })}
      <Button {...props} variant="outline" size="sm" class="max-w-56 gap-1.5" aria-label="Saved views">
        <Bookmark class="size-4 shrink-0" aria-hidden="true" />
        <span class="truncate">{openView ? openView.name : 'Saved views'}</span>
        {#if edited}
          <span class="shrink-0 rounded-sm bg-accent px-1 text-xs font-medium text-muted-foreground">Edited</span>
        {/if}
      </Button>
    {/snippet}
  </Popover.Trigger>
  <Popover.Content class="w-80 p-1" align="end">
    <div class="flex flex-col gap-0.5 border-b p-1 pb-1.5">
      <Button variant="ghost" size="sm" class="justify-start gap-1.5" onclick={startCreate}>
        <BookmarkPlus class="size-4" aria-hidden="true" />
        Save current view
      </Button>
      {#if openView && edited}
        {#if openView.canEdit}
          <Button
            variant="ghost"
            size="sm"
            class="justify-start gap-1.5"
            disabled={busy}
            title="Replace the saved filters, sort and range with the current ones"
            onclick={updateOpen}
          >
            <Save class="size-4" aria-hidden="true" />
            <span class="truncate">Update "{openView.name}"</span>
          </Button>
        {/if}
        <Button variant="ghost" size="sm" class="justify-start gap-1.5" onclick={startCreate}>
          <Copy class="size-4" aria-hidden="true" />
          Save as new
        </Button>
        <Button variant="ghost" size="sm" class="justify-start gap-1.5" onclick={discard}>
          <Undo2 class="size-4" aria-hidden="true" />
          Discard changes
        </Button>
      {/if}
    </div>

    <div class="max-h-80 overflow-y-auto p-1">
      {#if loading && !loaded}
        <p class="flex items-center gap-2 px-2 py-3 text-sm text-muted-foreground" role="status">
          <LoaderCircle class="size-4 animate-spin" aria-hidden="true" />
          Loading saved views
        </p>
      {:else if loadError && !loaded}
        <div class="flex items-center justify-between gap-2 px-2 py-2 text-sm">
          <span class="text-muted-foreground">Could not load saved views</span>
          <Button variant="outline" size="sm" onclick={() => load()}>Retry</Button>
        </div>
      {:else if views.length === 0}
        <p class="px-2 py-3 text-sm text-muted-foreground">No saved views yet</p>
      {:else}
        {#if mine.length > 0}
          <section aria-label="Your views" class="py-1">
            <h3 class="px-2 pb-1 text-xs font-medium text-muted-foreground">Your views</h3>
            <ul class="flex flex-col">
              {#each mine as view (view.id)}
                {@render row(view, false)}
              {/each}
            </ul>
          </section>
        {/if}
        {#if others.length > 0}
          <section aria-label="Organization" class="py-1">
            <h3 class="px-2 pb-1 text-xs font-medium text-muted-foreground">Organization</h3>
            <ul class="flex flex-col">
              {#each others as view (view.id)}
                {@render row(view, true)}
              {/each}
            </ul>
          </section>
        {/if}
      {/if}
    </div>
  </Popover.Content>
</Popover.Root>

<SaveSearchDialog
  bind:open={dialogOpen}
  mode={dialogMode}
  initialName={dialogMode === 'rename' ? (renameTarget?.name ?? '') : ''}
  initialVisibility={dialogMode === 'rename' ? (renameTarget?.visibility ?? 'private') : 'private'}
  showVisibility={dialogMode === 'create' || (renameTarget !== null && isMine(renameTarget))}
  {busy}
  createTitle="Save view"
  renameTitle="Rename view"
  createDescription="Saves the current filters, sort, tab and time range."
  onSubmit={submitDialog}
/>

<ConfirmDialog
  bind:open={confirmOpen}
  title="Delete saved view"
  description={deleteTarget ? `"${deleteTarget.name}" will be removed for everyone who can see it.` : undefined}
  confirmLabel="Delete"
  onConfirm={confirmDelete}
/>
