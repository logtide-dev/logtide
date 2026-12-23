<!-- The exceptions of a rule, a row each, inside the tuning card. -->
<script lang="ts">
  import { untrack } from 'svelte';
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import type { SigmaException, SigmaExceptionListItem } from '@logtide/shared';
  import { sigmaAPI } from '$lib/api/sigma';
  import { toastStore } from '$lib/stores/toast';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import { describeCondition, exceptionSentence } from '$lib/components/siem/shared/exception-text';
  import AddExceptionDialog from '$lib/components/siem/shared/AddExceptionDialog.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import EditExceptionDialog from './EditExceptionDialog.svelte';

  interface Props {
    organizationId: string;
    ruleId: string;
    ruleTitle: string;
    /** Owners and admins add, change and remove exceptions; members only read them. */
    canManage?: boolean;
    /** A new value reads the list again: an exception was added elsewhere. */
    version?: number;
  }

  let { organizationId, ruleId, ruleTitle, canManage = true, version = 0 }: Props = $props();

  const FEW = 10;

  let exceptions = $state<SigmaException[]>([]);
  let loading = $state(false);
  let error = $state('');
  let all = $state(false);
  let addOpen = $state(false);
  let editOpen = $state(false);
  let editing = $state<SigmaExceptionListItem | null>(null);
  let deleteOpen = $state(false);
  let toDelete = $state<SigmaException | null>(null);

  const shown = $derived(all ? exceptions : exceptions.slice(0, FEW));

  let sequence = 0;

  async function load() {
    const seq = ++sequence;
    loading = true;
    error = '';
    try {
      const res = await sigmaAPI.listExceptions(ruleId, organizationId);
      if (seq !== sequence) return;
      exceptions = res.exceptions;
    } catch (e) {
      if (seq !== sequence) return;
      error = e instanceof Error ? e.message : 'Failed to load exceptions';
    } finally {
      if (seq === sequence) loading = false;
    }
  }

  $effect(() => {
    ruleId;
    organizationId;
    exceptions = [];
    all = false;
    load();
  });

  $effect(() => {
    if (version > 0) untrack(() => load());
  });

  const expired = (e: SigmaException) => e.expiresAt !== null && new Date(e.expiresAt).getTime() <= Date.now();
  const exact = (e: SigmaException) => e.conditions.map(describeCondition).join(' and ');

  function edit(e: SigmaException) {
    editing = { ...e, ruleTitle, projectId: null, createdByName: null };
    editOpen = true;
  }

  function askDelete(e: SigmaException) {
    toDelete = e;
    deleteOpen = true;
  }

  async function remove() {
    if (!toDelete) return;
    try {
      await sigmaAPI.deleteException(ruleId, toDelete.id, organizationId);
      toastStore.success('Exception deleted');
      await load();
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Failed to delete exception');
      throw e;
    }
  }
</script>

<div class="space-y-3">
  <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
    <div class="min-w-0">
      <h3 class="font-medium">Exceptions</h3>
      <p class="text-muted-foreground">What fits one is skipped: no detection, no incident, no notice.</p>
    </div>
    {#if canManage}
      <Button
        {@attach shortcutKey(PAGE_KEYS.create, 'New exception')}
        variant="outline"
        size="sm"
        class="max-md:h-11 max-md:w-full"
        onclick={() => (addOpen = true)}
      >
        Add exception
      </Button>
    {/if}
  </div>

  {#if error}
    <EmptyState variant="error" title="Could not load exceptions" description={error}>
      {#snippet actions()}
        <Button variant="outline" size="sm" onclick={load}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else if loading && exceptions.length === 0}
    <div aria-busy="true"><span role="status" class="sr-only">Loading exceptions</span><Skeleton height="2.75rem" width="100%" /></div>
  {:else if exceptions.length === 0}
    <p class="flex min-h-11 items-center rounded-md border px-3 text-muted-foreground">No exceptions: everything it finds counts.</p>
  {:else}
    <ul class="divide-y divide-border rounded-md border" aria-label="Exceptions of this rule">
      {#each shown as e (e.id)}
        <li class="flex items-start justify-between gap-3 px-3 py-1.5 max-md:flex-col max-md:gap-1">
          <div class="min-w-0">
            <p class="break-words {expired(e) ? 'text-muted-foreground' : 'font-medium'}" title={exact(e)}>
              {exceptionSentence(e)}, {#if !e.expiresAt}for good{:else}{expired(e) ? 'ended' : 'until'} <Timestamp value={e.expiresAt} precision="minute" />{/if}
              {#if expired(e)}<span class="ml-1 rounded-full border bg-muted px-2 py-0.5 text-xs font-medium">Expired</span>{/if}
            </p>
            <p class="break-words text-xs text-muted-foreground">
              {e.reason ? `Why: ${e.reason}` : 'No reason given'} · held back {e.hitCount.toLocaleString('en-US')}
              {e.hitCount === 1 ? 'match' : 'matches'}{#if e.lastHitAt}, last <Timestamp value={e.lastHitAt} relative />{/if}
            </p>
          </div>
          {#if canManage}
            <div class="flex shrink-0 items-center gap-1">
              <Button variant="ghost" size="sm" class="h-8 max-md:h-11" aria-label="Edit exception: {exceptionSentence(e)}" onclick={() => edit(e)}>
                Edit
              </Button>
              <Button
                variant="ghost"
                size="icon"
                class="size-8 max-md:size-11"
                aria-label="Delete exception: {exceptionSentence(e)}"
                onclick={() => askDelete(e)}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
    {#if exceptions.length > shown.length}
      <Button variant="ghost" size="sm" class="max-md:h-11" onclick={() => (all = true)}>
        Show all {exceptions.length.toLocaleString('en-US')} exceptions
      </Button>
    {/if}
  {/if}
</div>

<AddExceptionDialog
  bind:open={addOpen}
  {organizationId}
  {ruleId}
  {ruleTitle}
  onCreated={() => load()}
/>
<EditExceptionDialog bind:open={editOpen} {organizationId} exception={editing} onSaved={load} />

<ConfirmDialog
  bind:open={deleteOpen}
  title="Delete exception"
  description="Matching logs will create detections again. This cannot be undone."
  confirmLabel="Delete exception"
  onConfirm={remove}
/>
