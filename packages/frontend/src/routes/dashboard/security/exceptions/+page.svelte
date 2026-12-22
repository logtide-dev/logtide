<script lang="ts">
  import { SOURCE_LABEL, sourceHref } from '$lib/components/siem/detections/detections-model';
  import { untrack, type Snippet } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import type { SigmaExceptionListItem } from '@logtide/shared';
  import { describeCondition, exceptionSentence } from '$lib/components/siem/shared/exception-text';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { toastStore } from '$lib/stores/toast';
  import { sigmaAPI } from '$lib/api/sigma';
  import { exceptionListAPI } from '$lib/api/sigma-tuning';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import RowMenu from '$lib/components/siem/shared/RowMenu.svelte';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import ListFilters from '$lib/components/app/ListFilters.svelte';
  import FilterChips from '$lib/components/app/FilterChips.svelte';
  import type { FilterChip } from '$lib/components/app/filter-chips';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import { SelectField } from '$lib/components/ui/select';
  import EditExceptionDialog from '$lib/components/siem/rules/EditExceptionDialog.svelte';

  const PAGE_SIZE = 50;

  let exceptions = $state<SigmaExceptionListItem[]>([]);
  let total = $state(0);
  let loading = $state(true);
  let error = $state('');
  let selected = $state<string[]>([]);
  let editOpen = $state(false);
  let editing = $state<SigmaExceptionListItem | null>(null);
  let deleteOpen = $state(false);
  let toDelete = $state<SigmaExceptionListItem[]>([]);

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const canManage = $derived(
    $currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin'
  );
  const shown = $derived.by(() => {
    const raw = page.url.searchParams.get('state');
    return raw === 'active' || raw === 'expired' ? raw : '';
  });
  const ruleId = $derived(page.url.searchParams.get('rule') ?? '');
  const pageNumber = $derived(Math.max(1, Number(page.url.searchParams.get('page')) || 1));

  let sequence = 0;

  async function load() {
    const org = $currentOrganization;
    if (!org) return;
    const current = ++sequence;
    loading = true;
    error = '';
    try {
      const res = await exceptionListAPI.list({
        organizationId: org.id,
        ruleId: ruleId || undefined,
        state: shown || undefined,
        limit: PAGE_SIZE,
        offset: (pageNumber - 1) * PAGE_SIZE,
      });
      if (current !== sequence) return;
      exceptions = res.exceptions;
      total = res.total;
      selected = selected.filter((id) => res.exceptions.some((e) => e.id === id));
    } catch (e) {
      if (current !== sequence) return;
      error = e instanceof Error ? e.message : 'Failed to load exceptions';
    } finally {
      if (current === sequence) loading = false;
    }
  }

  let listedOrg = '';
  $effect(() => {
    const org = $currentOrganization?.id;
    if (!browser || !org) return;
    page.url.search;
    untrack(() => {
      if (listedOrg !== org) {
        listedOrg = org;
        exceptions = [];
        total = 0;
        selected = [];
      }
      load();
    });
  });

  function setParams(patch: Record<string, string>) {
    const params = new URLSearchParams(page.url.searchParams);
    for (const [key, value] of Object.entries(patch)) {
      if (value) params.set(key, value);
      else params.delete(key);
    }
    const qs = params.toString();
    goto(qs ? `?${qs}` : page.url.pathname, { replaceState: true, keepFocus: true, noScroll: true });
  }

  const expired = (e: SigmaExceptionListItem) => !!e.expiresAt && new Date(e.expiresAt).getTime() <= Date.now();
  const count = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'exception' : 'exceptions'}`;

  /** Recreates deleted exceptions. An expired one cannot be created again. */
  async function restore(organizationId: string, removed: SigmaExceptionListItem[]) {
    let back = 0;
    try {
      for (const e of removed) {
        await sigmaAPI.createException(e.ruleId, organizationId, {
          conditions: e.conditions,
          reason: e.reason ?? undefined,
          expiresAt: e.expiresAt,
        });
        back++;
      }
      toastStore.success(`${count(back)} put back. Their counts start again from zero.`);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not put everything back');
    }
    await load();
  }

  async function remove() {
    const org = $currentOrganization;
    if (!org) return;
    const removed: SigmaExceptionListItem[] = [];
    try {
      for (const e of toDelete) {
        await sigmaAPI.deleteException(e.ruleId, e.id, org.id);
        removed.push(e);
      }
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not delete everything');
    }
    const restorable = removed.filter((e) => !expired(e));
    if (restorable.length > 0) {
      toastStore.successWithAction(
        `${count(removed.length)} deleted`,
        { label: 'Undo', onClick: () => restore(org.id, restorable) },
        10_000,
      );
    } else if (removed.length > 0) {
      toastStore.success(`${count(removed.length)} deleted`);
    }
    selected = [];
    await load();
  }

  function askDelete(list: SigmaExceptionListItem[]) {
    toDelete = list;
    deleteOpen = true;
  }

  function edit(e: SigmaExceptionListItem) {
    editing = e;
    editOpen = true;
  }

  const selecting = $derived(canManage && selected.length > 0);
  const STATES: Record<string, string> = { active: 'Active', expired: 'Expired' };
  const chips = $derived<FilterChip[]>([
    ...(shown ? [{ label: `Show: ${STATES[shown]}`, onRemove: () => setParams({ state: '', page: '' }) }] : []),
    ...(ruleId
      ? [{ label: `Rule: ${exceptions.find((e) => e.ruleId === ruleId)?.ruleTitle ?? 'one rule'}`, onRemove: () => setParams({ rule: '', page: '' }) }]
      : []),
  ]);
  const clearFilters = () => setParams({ state: '', rule: '', page: '' });

  /** The exact conditions, for who wants them, without opening the exception. */
  const exact = (e: SigmaExceptionListItem) => e.conditions.map(describeCondition).join(' and ');
  /** A rule was named by its page; anything else says what it is. */
  const kindOf = (e: SigmaExceptionListItem) => (!e.sourceKind || e.sourceKind === 'sigma' ? 'Rule' : SOURCE_LABEL[e.sourceKind]);

  // svelte-check sees two copies of the Snippet type.
  const asSnippet = (s: unknown) => s as Snippet;
  const snip = (s: unknown) => s as Snippet<[SigmaExceptionListItem]>;
  const columns = $derived.by<DataTableColumn<SigmaExceptionListItem>[]>(() => [
    { key: 'what', header: 'What is ignored', class: 'w-full max-w-0 min-w-64', cell: snip(whatCell) },
    { key: 'where', header: 'Found by', class: 'max-w-48 max-xl:hidden', cell: snip(whereCell) },
    { key: 'hits', header: 'Held back', class: 'whitespace-nowrap text-right', cell: snip(hitsCell) },
    ...(canManage ? [{ key: 'actions', header: '', class: 'w-10', cell: snip(actionsCell) }] : []),
  ]);
</script>

{#snippet whatCell(e: SigmaExceptionListItem)}
  <!-- A sentence is read whole: it goes on a second line rather than being cut. -->
  <p class="break-words {expired(e) ? 'text-muted-foreground' : 'font-medium'}" title={exact(e)}>
    {exceptionSentence(e)}, {#if !e.expiresAt}for good{:else}{expired(e) ? 'ended' : 'until'} <Timestamp value={e.expiresAt} precision="minute" />{/if}
    {#if expired(e)}<span class="ml-1 rounded-full border bg-muted px-2 py-0.5 text-xs font-medium">Expired</span>{/if}
  </p>
  <p class="break-words text-xs text-muted-foreground">
    {e.reason ? `Why: ${e.reason}` : 'No reason given'}{#if e.createdByName}{' '}· by {e.createdByName}{/if}
  </p>
{/snippet}
{#snippet whereCell(e: SigmaExceptionListItem)}
  {@const href = sourceHref(e.sourceKind ?? 'sigma', e.ruleId)}
  {#if href}
    <a {href} class="block truncate text-primary-text hover:underline max-md:whitespace-normal" title={e.ruleTitle}>{e.ruleTitle}</a>
  {:else}
    <span class="block truncate max-md:whitespace-normal" title={e.ruleTitle}>{e.ruleTitle}</span>
  {/if}
  <p class="text-xs text-muted-foreground">{kindOf(e)}</p>
{/snippet}
{#snippet hitsCell(e: SigmaExceptionListItem)}
  <p class="tabular-nums">{e.hitCount.toLocaleString('en-US')} {e.hitCount === 1 ? 'match' : 'matches'}</p>
  <p class="text-xs text-muted-foreground">
    {#if e.lastHitAt}last <Timestamp value={e.lastHitAt} relative />{:else}never used{/if}
  </p>
{/snippet}
{#snippet actionsCell(e: SigmaExceptionListItem)}
  {@const href = sourceHref(e.sourceKind ?? 'sigma', e.ruleId)}
  <RowMenu
    name="exception: {exceptionSentence(e)}"
    actions={[
      { label: 'Edit', onSelect: () => edit(e) },
      ...(href ? [{ label: `Open the ${e.sourceKind === 'detector' ? 'detector' : 'rule'}`, href }] : []),
      { label: 'Delete', destructive: true, onSelect: () => askDelete([e]) },
    ]}
  />
{/snippet}
{#snippet mobileRow(e: SigmaExceptionListItem)}
  <div class="flex items-start gap-2 text-sm">
    <div class="min-w-0 flex-1 space-y-1.5">
      {@render whatCell(e)}
      {@render whereCell(e)}
      <div class="flex flex-wrap gap-x-2 text-xs"><span class="text-muted-foreground">Held back</span>{@render hitsCell(e)}</div>
    </div>
    {#if canManage}{@render actionsCell(e)}{/if}
  </div>
{/snippet}
{#snippet bulk()}
  <div class="flex flex-wrap items-center gap-2" role="region" aria-label="Bulk actions">
    <Button size="sm" variant="destructive" class="max-md:h-11" onclick={() => askDelete(exceptions.filter((e) => selected.includes(e.id)))}>Delete</Button>
    <Button size="sm" variant="ghost" class="max-md:h-11" onclick={() => (selected = [])}>Clear selection</Button>
  </div>
{/snippet}

<svelte:head>
  <title>Exceptions - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <SecurityHeader
    section="exceptions"
    description="What rules and detectors find and you want ignored: no detection, no incident and no notification."
  />

  <div class="space-y-4">
    <div class="space-y-2">
      <ListFilters>
        <SelectField
          aria-label="Show"
          class="h-9 w-auto max-md:h-11 max-md:w-full"
          value={shown}
          onValueChange={(v) => setParams({ state: v, page: '' })}
          options={[{ value: '', label: 'All exceptions' }, ...Object.entries(STATES).map(([value, label]) => ({ value, label }))]}
        />
      </ListFilters>
      <FilterChips {chips} onClear={clearFilters} />
    </div>

    <ListPanel
      label="Exceptions"
      count={error ? null : total}
      noun={['exception', 'exceptions']}
      title={selecting ? `${selected.length.toLocaleString('en-US')} selected` : undefined}
      note={canManage ? undefined : 'Only owners and admins can change exceptions'}
      {loading}
      controls={selecting ? asSnippet(bulk) : undefined}
    >
      {#if error}
        <EmptyState variant="error" title="Could not load exceptions" description={error}>
          {#snippet actions()}
            <Button variant="outline" size="sm" onclick={load}>Retry</Button>
          {/snippet}
        </EmptyState>
      {:else if !loading && total === 0 && !shown && !ruleId}
        <EmptyState
          variant="no-data"
          title="No exceptions yet"
          description="When a rule keeps finding something harmless, such as your own backup job, tell it to ignore that one case. Do it from the rule, or when you mark an incident as a false positive."
        >
          {#snippet actions()}
            <Button variant="outline" size="sm" href="/dashboard/security/rules">Open detection rules</Button>
          {/snippet}
        </EmptyState>
      {:else if !loading && exceptions.length === 0}
        <EmptyState variant="no-results" title="No exceptions match this choice" description="Show all of them, or remove a filter">
          {#snippet actions()}
            <Button variant="outline" size="sm" onclick={clearFilters}>Clear filters</Button>
          {/snippet}
        </EmptyState>
      {:else}
        <DataTable
          {columns}
          rows={exceptions}
          rowKey={(e: SigmaExceptionListItem) => e.id}
          rowLabel={(e: SigmaExceptionListItem) => `exception: ${exceptionSentence(e)}`}
          loading={loading && exceptions.length === 0}
          selectable={canManage}
          bind:selected
          mobileRow={snip(mobileRow)}
          mobileSkeletonClass="h-32"
          onRowClick={canManage ? edit : undefined}
        />
      {/if}
      {#snippet footer()}
        {#if !error}
          <Pagination page={pageNumber} pageSize={PAGE_SIZE} {total} onPageChange={(p) => setParams({ page: p > 1 ? String(p) : '' })} />
        {/if}
      {/snippet}
    </ListPanel>
  </div>
</div>

{#if $currentOrganization}
  <EditExceptionDialog bind:open={editOpen} organizationId={$currentOrganization.id} exception={editing} onSaved={load} />
{/if}

<ConfirmDialog
  bind:open={deleteOpen}
  title="Delete exceptions"
  description="Delete {count(toDelete.length)}? Matching logs create detections again."
  confirmLabel="Delete"
  onConfirm={remove}
/>
