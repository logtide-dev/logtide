<script lang="ts">
  import type { Snippet } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { toastStore } from '$lib/stores/toast';
  import { sigmaTuningAPI, type SyncEntry, type SyncEntryStatus, type SyncRun } from '$lib/api/sigma-tuning';
  import { formatDateTime } from '$lib/utils/datetime';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import DebouncedSearch from '$lib/components/siem/shared/DebouncedSearch.svelte';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import ListFilters from '$lib/components/app/ListFilters.svelte';
  import PageSkeleton from '$lib/components/app/PageSkeleton.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import { Button } from '$lib/components/ui/button';
  import { SelectField } from '$lib/components/ui/select';
  import Download from '@lucide/svelte/icons/download';

  const PAGE_SIZE = 50;
  const LABELS: Record<SyncEntryStatus, string> = {
    error: 'Error',
    warning: 'Warning',
    unsupported: 'Cannot run',
  };

  let runs = $state<SyncRun[]>([]);
  let runsLoading = $state(true);
  let runsError = $state('');
  let entries = $state<SyncEntry[]>([]);
  let total = $state(0);
  let loading = $state(false);
  let error = $state('');
  let downloading = $state(false);

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const param = (name: string) => page.url.searchParams.get(name) ?? '';
  const run = $derived(runs.find((r) => r.id === param('run')) ?? runs[0]);
  const status = $derived(
    (['error', 'warning', 'unsupported'] as const).find((s) => s === param('status')),
  );
  const search = $derived(param('q'));
  const pageNumber = $derived(Math.max(1, Number(param('page')) || 1));

  let runSequence = 0;

  async function loadRuns(organizationId: string) {
    const current = ++runSequence;
    runsLoading = true;
    runsError = '';
    try {
      const res = await sigmaTuningAPI.syncRuns(organizationId);
      if (current === runSequence) runs = res.runs;
    } catch (e) {
      if (current === runSequence) runsError = e instanceof Error ? e.message : 'Failed to load sync results';
    } finally {
      if (current === runSequence) runsLoading = false;
    }
  }

  $effect(() => {
    const org = $currentOrganization;
    if (!browser || !org) return;
    runs = [];
    loadRuns(org.id);
  });

  let sequence = 0;

  async function loadEntries(organizationId: string, runId: string) {
    const current = ++sequence;
    loading = true;
    error = '';
    try {
      const res = await sigmaTuningAPI.syncEntries(runId, {
        organizationId,
        status,
        search: search || undefined,
        limit: PAGE_SIZE,
        offset: (pageNumber - 1) * PAGE_SIZE,
      });
      if (current !== sequence) return;
      entries = res.entries;
      total = res.total;
    } catch (e) {
      if (current !== sequence) return;
      error = e instanceof Error ? e.message : 'Failed to load the result';
    } finally {
      if (current === sequence) loading = false;
    }
  }

  const runId = $derived(run?.id);

  $effect(() => {
    const org = $currentOrganization;
    const id = runId;
    if (!browser || !org || !id) return;
    page.url.search;
    loadEntries(org.id, id);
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

  async function download() {
    const org = $currentOrganization;
    if (!org || !run) return;
    downloading = true;
    try {
      const blob = await sigmaTuningAPI.syncCsv(run.id, {
        organizationId: org.id,
        status,
        search: search || undefined,
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `sigma-sync-${run.startedAt.slice(0, 10)}.csv`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not download the file');
    } finally {
      downloading = false;
    }
  }

  const number = (n: number) => n.toLocaleString('en-US');

  /** The figures of a sync as people say them. */
  const summary = (r: SyncRun) =>
    [
      `${number(r.imported)} imported`,
      `${number(r.skipped)} skipped`,
      `${number(r.failed)} failed`,
      `${number(r.unsupported)} left off because they cannot run`,
    ].join(', ');

  type Row = SyncEntry & { key: number };
  const rows = $derived<Row[]>(entries.map((entry, key) => ({ ...entry, key })));
  // svelte-check sees two copies of the Snippet type.
  const snip = (s: unknown) => s as Snippet<[Row]>;
  const columns = $derived<DataTableColumn<Row>[]>([
    { key: 'status', header: 'Result', class: 'whitespace-nowrap', cell: snip(statusCell) },
    { key: 'rule', header: 'Rule', class: 'w-1/2 max-w-0 min-w-52', cell: snip(ruleCell) },
    { key: 'message', header: 'Why', class: 'w-1/2 min-w-52', cell: snip(messageCell) },
  ]);
</script>

<svelte:head>
  <title>Sync results - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <SecurityHeader
    section="sources"
    title="Sync results"
    description="What each sync from SigmaHQ brought in, and what it could not."
    breadcrumbs={[
      { label: 'Rules', href: '/dashboard/security/rules' },
      { label: 'Sources', href: '/dashboard/security/rules/sources' },
      { label: 'Sync results' },
    ]}
    more={[
      { label: 'Download as CSV', icon: Download, disabled: !run || downloading || total === 0, onSelect: download },
      { label: 'See all rules that cannot run', href: '/dashboard/security/rules?readiness=not_supported' },
    ]}
  />

  {#if runsError}
    <EmptyState variant="error" title="Could not load sync results" description={runsError}>
      {#snippet actions()}
        <Button variant="outline" onclick={() => $currentOrganization && loadRuns($currentOrganization.id)}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else if runsLoading}
    <PageSkeleton label="Loading sync results" rows={2} rowClass="h-64" />
  {:else if !run}
    <EmptyState
      variant="no-data"
      title="No sync results yet"
      description="Results are kept from the next sync from SigmaHQ on."
    >
      {#snippet actions()}
        <Button variant="outline" href="/dashboard/security/rules">Go to detection rules</Button>
      {/snippet}
    </EmptyState>
  {:else}
    <div class="space-y-4">
      <ListFilters>
        <DebouncedSearch
          label="Search the result"
          placeholder="Search a rule or a message"
          maxlength={100}
          value={search}
          onChange={(q) => setParams({ q, page: '' })}
        />
        <SelectField
          aria-label="Sync"
          class="h-9 w-auto max-md:h-11 max-md:w-full"
          value={run.id}
          onValueChange={(v) => setParams({ run: v, page: '' })}
          options={runs.map((r) => ({
            value: r.id,
            label: `${formatDateTime(r.startedAt)}${r.success ? '' : ' (failed)'}`,
          }))}
        />
        <SelectField
          aria-label="Show"
          class="h-9 w-auto max-md:h-11 max-md:w-full"
          value={status ?? ''}
          onValueChange={(v) => setParams({ status: v, page: '' })}
          options={[
            { value: '', label: 'Everything' },
            { value: 'error', label: 'Errors' },
            { value: 'warning', label: 'Warnings' },
            { value: 'unsupported', label: 'Rules that cannot run' },
          ]}
        />
      </ListFilters>

      <ListPanel label="Result of the sync" title={summary(run)}>
        {#if error}
          <EmptyState variant="error" title="Could not load the result" description={error}>
            {#snippet actions()}
              <Button variant="outline" size="sm" onclick={() => $currentOrganization && run && loadEntries($currentOrganization.id, run.id)}>Retry</Button>
            {/snippet}
          </EmptyState>
        {:else if !loading && entries.length === 0}
          <EmptyState
            variant={status || search ? 'no-results' : 'no-data'}
            title={status || search ? 'Nothing matches this choice' : 'This sync had no errors or warnings'}
            description={status || search ? 'Try a different search or show everything.' : 'Every rule came in as it is.'}
          />
        {:else}
          <DataTable
            {columns}
            {rows}
            rowKey={(row: Row) => String(row.key)}
            loading={loading && entries.length === 0}
            mobileRow={snip(mobileRow)}
            rowHref={(row: Row) => (row.sigmaRuleId ? `/dashboard/security/rules/${row.sigmaRuleId}` : undefined)}
          />
        {/if}
        {#snippet footer()}
          {#if !error}
            <Pagination page={pageNumber} pageSize={PAGE_SIZE} {total} onPageChange={(p) => setParams({ page: p > 1 ? String(p) : '' })} />
          {/if}
        {/snippet}
      </ListPanel>
    </div>
  {/if}
</div>

{#snippet statusCell(row: Row)}<span class="rounded-full border px-2 py-0.5 text-xs font-medium">{LABELS[row.status]}</span>{/snippet}
{#snippet ruleCell(row: Row)}
  {#if row.sigmaRuleId}
    <a href="/dashboard/security/rules/{row.sigmaRuleId}" class="block truncate font-medium hover:underline max-md:whitespace-normal max-md:break-words" title={row.title ?? row.rule}>{row.title ?? row.rule}</a>
  {:else}
    <span class="block truncate font-medium max-md:whitespace-normal max-md:break-words" title={row.title ?? row.rule}>{row.title ?? row.rule}</span>
  {/if}
  {#if row.title && row.rule !== row.title}
    <p class="truncate font-mono text-xs text-muted-foreground max-md:whitespace-normal max-md:break-all" title={row.rule}>{row.rule}</p>
  {/if}
{/snippet}
{#snippet messageCell(row: Row)}<span class="break-words">{row.message}</span>{/snippet}
{#snippet mobileRow(row: Row)}
  <div class="space-y-1 text-sm">
    {@render statusCell(row)}
    {@render ruleCell(row)}
    <p>{@render messageCell(row)}</p>
  </div>
{/snippet}
