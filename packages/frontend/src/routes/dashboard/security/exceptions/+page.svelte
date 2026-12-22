<script lang="ts">
  import { SOURCE_LABEL } from '$lib/components/siem/detections/detections-model';
  import type { Snippet } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import type { SigmaExceptionListItem } from '@logtide/shared';
  import { describeCondition as describe } from '$lib/components/siem/shared/exception-text';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { toastStore } from '$lib/stores/toast';
  import { sigmaAPI } from '$lib/api/sigma';
  import { exceptionListAPI } from '$lib/api/sigma-tuning';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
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

  $effect(() => {
    if (!browser || !$currentOrganization) return;
    page.url.search;
    load();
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
          expiresAt: e.expiresAt ?? undefined,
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

  const snip = (s: unknown) => s as Snippet<[SigmaExceptionListItem]>;
  const columns = $derived.by<DataTableColumn<SigmaExceptionListItem>[]>(() => [
    { key: 'rule', header: 'Rule', class: 'min-w-[12rem]', cell: snip(ruleCell) },
    { key: 'conditions', header: 'Skips matches where', cell: snip(conditionsCell) },
    { key: 'reason', header: 'Reason', cell: snip(reasonCell) },
    { key: 'expires', header: 'Expires', cell: snip(expiresCell) },
    { key: 'hits', header: 'Skipped', class: 'text-right', cell: snip(hitsCell) },
    ...(canManage ? [{ key: 'actions', header: '', class: 'w-10', cell: snip(actionsCell) }] : []),
  ]);
</script>

{#snippet ruleCell(e: SigmaExceptionListItem)}
  {#if !e.sourceKind || e.sourceKind === 'sigma'}
    <a href="/dashboard/security/rules/{e.ruleId}" class="font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      {e.ruleTitle}
    </a>
  {:else}
    <span class="font-medium">{e.ruleTitle}</span>
    <p class="text-xs text-muted-foreground">{SOURCE_LABEL[e.sourceKind]}</p>
  {/if}
  {#if e.createdByName}
    <p class="text-xs text-muted-foreground">Added by {e.createdByName}</p>
  {/if}
{/snippet}
{#snippet conditionsCell(e: SigmaExceptionListItem)}
  <ul class="flex flex-wrap gap-1">
    {#each e.conditions as c, i (i)}
      <li class="break-all rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-xs">{describe(c)}</li>
    {/each}
  </ul>
{/snippet}
{#snippet reasonCell(e: SigmaExceptionListItem)}
  <span class="text-sm">{e.reason ?? '-'}</span>
{/snippet}
{#snippet expiresCell(e: SigmaExceptionListItem)}
  {#if !e.expiresAt}
    <span class="text-muted-foreground">Never</span>
  {:else}
    <Timestamp value={e.expiresAt} precision="minute" />
    {#if expired(e)}
      <span class="ml-1 rounded-full border border-border bg-muted px-2 py-0.5 text-xs">Expired</span>
    {/if}
  {/if}
{/snippet}
{#snippet hitsCell(e: SigmaExceptionListItem)}
  <span class="tabular-nums">{e.hitCount.toLocaleString('en-US')}</span>
{/snippet}
{#snippet actionsCell(e: SigmaExceptionListItem)}
  <div class="flex justify-end gap-1">
    <Button variant="outline" size="sm" aria-label="Edit exception of {e.ruleTitle}: {e.conditions.map(describe).join(' and ')}" onclick={() => edit(e)}>Edit</Button>
    <Button variant="ghost" size="sm" aria-label="Delete exception of {e.ruleTitle}: {e.conditions.map(describe).join(' and ')}" onclick={() => askDelete([e])}>Delete</Button>
  </div>
{/snippet}
{#snippet mobileRow(e: SigmaExceptionListItem)}
  <div class="space-y-2">
    <div>{@render ruleCell(e)}</div>
    {@render conditionsCell(e)}
    {#if e.reason}<p>{@render reasonCell(e)}</p>{/if}
    <p class="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
      <span>Expires {@render expiresCell(e)}</span>
      <span>Skipped {@render hitsCell(e)}</span>
    </p>
    {#if canManage}{@render actionsCell(e)}{/if}
  </div>
{/snippet}

<svelte:head>
  <title>Exceptions - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <PageHeader
    title="Exceptions"
    description="Matches that fit an exception are skipped, so they create no detection and no notification."
    appliesTo="organization"
  />

  <div class="space-y-4">
    <div class="flex flex-wrap items-center gap-3">
      <SelectField
        aria-label="Show"
        class="h-10 w-auto max-md:w-full"
        value={shown}
        onValueChange={(v) => setParams({ state: v, page: '' })}
        options={[
          { value: '', label: 'All exceptions' },
          { value: 'active', label: 'Active' },
          { value: 'expired', label: 'Expired' },
        ]}
      />
      {#if ruleId}
        <Button variant="ghost" size="sm" onclick={() => setParams({ rule: '', page: '' })}>Show every rule</Button>
      {/if}
      {#if !canManage}
        <p class="text-sm text-muted-foreground">Only owners and admins can change exceptions.</p>
      {/if}
    </div>

    {#if canManage && selected.length > 0}
      <div class="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/50 px-3 py-2" role="region" aria-label="Bulk actions">
        <span class="text-sm">{selected.length.toLocaleString('en-US')} selected</span>
        <Button size="sm" variant="destructive" onclick={() => askDelete(exceptions.filter((e) => selected.includes(e.id)))}>Delete</Button>
        <Button size="sm" variant="ghost" onclick={() => (selected = [])}>Clear selection</Button>
      </div>
    {/if}

    {#if error}
      <EmptyState variant="error" title="Could not load exceptions" description={error}>
        {#snippet actions()}
          <Button variant="outline" onclick={load}>Retry</Button>
        {/snippet}
      </EmptyState>
    {:else if !loading && total === 0 && !shown && !ruleId}
      <EmptyState
        variant="no-data"
        title="No exceptions yet"
        description="Add one from a rule, or when you mark an incident as a false positive."
      >
        {#snippet actions()}
          <Button variant="outline" href="/dashboard/security/rules">Open detection rules</Button>
        {/snippet}
      </EmptyState>
    {:else}
      <DataTable
        {columns}
        rows={exceptions}
        rowKey={(e: SigmaExceptionListItem) => e.id}
        rowLabel={(e: SigmaExceptionListItem) => `exception of ${e.ruleTitle}`}
        {loading}
        selectable={canManage}
        bind:selected
        mobileRow={snip(mobileRow)}
      >
        {#snippet empty()}No exceptions match this choice{/snippet}
      </DataTable>
      <Pagination page={pageNumber} pageSize={PAGE_SIZE} {total} onPageChange={(p) => setParams({ page: p > 1 ? String(p) : '' })} />
    {/if}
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
