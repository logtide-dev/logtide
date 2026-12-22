<script lang="ts">
  import ListKeys from '$lib/components/app/ListKeys.svelte';
  import { onDestroy, untrack, type Snippet } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { toastStore } from '$lib/stores/toast';
  import {
    sourcesAPI,
    type SigmaRepository,
    type SigmaHQSource,
    type SyncChange,
    type SyncChangeDetail,
    type SyncChangeKind,
    type SyncRun,
  } from '$lib/api/sigma-sources';
  import { formatDateTime } from '$lib/utils/datetime';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import ListFilters from '$lib/components/app/ListFilters.svelte';
  import PageSkeleton from '$lib/components/app/PageSkeleton.svelte';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import SourceStatusLine from '$lib/components/siem/sources/SourceStatusLine.svelte';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import { Button } from '$lib/components/ui/button';
  import { SelectField } from '$lib/components/ui/select';
  import Spinner from '$lib/components/Spinner.svelte';
  import YamlDiff from '$lib/components/siem/sources/YamlDiff.svelte';
  import { CHANGE_KINDS, countSummary, shortCommit, whyWaiting } from '$lib/components/siem/sources/source-text';

  const PAGE_SIZE = 50;
  const POLL_MS = 4000;

  let source = $state<SigmaRepository | SigmaHQSource | null>(null);
  let runs = $state<SyncRun[]>([]);
  let loading = $state(true);
  let error = $state('');
  let changes = $state<SyncChange[]>([]);
  let total = $state(0);
  let changesLoading = $state(false);
  let changesError = $state('');
  let opened = $state<Record<string, SyncChangeDetail | 'loading' | string>>({});
  let confirming = $state<'accept' | 'dismiss' | null>(null);

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const canManage = $derived(
    $currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin'
  );
  const param = (name: string) => page.url.searchParams.get(name) ?? '';
  const sourceId = $derived(param('source') || 'sigmahq');
  const kind = $derived(
    (Object.keys(CHANGE_KINDS) as SyncChangeKind[]).find((k) => k === param('kind')),
  );
  const pageNumber = $derived(Math.max(1, Number(param('page')) || 1));
  const run = $derived(
    runs.find((r) => r.id === param('run')) ?? runs.find((r) => r.state === 'waiting') ?? runs[0],
  );
  const sourceName = $derived(source && 'name' in source ? source.name : 'SigmaHQ');
  const waiting = $derived(run?.state === 'waiting' && !run.applying);

  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  onDestroy(() => clearTimeout(timer));

  async function load(organizationId: string, from: string, quiet = false) {
    const current = ++sequence;
    clearTimeout(timer);
    if (!quiet) {
      loading = true;
      error = '';
    }
    try {
      const [found, list] = await Promise.all([
        from === 'sigmahq'
          ? sourcesAPI.sigmahq(organizationId).then((r) => r.sigmahq)
          : sourcesAPI.repositories(organizationId).then((r) => r.repositories.find((x) => x.id === from) ?? null),
        sourcesAPI.runs(organizationId, from),
      ]);
      if (current !== sequence) return;
      source = found;
      runs = list.runs;
      if (runs.some((r) => r.applying) || found?.syncing) {
        timer = setTimeout(() => load(organizationId, from, true), POLL_MS);
      }
    } catch (e) {
      if (current !== sequence || quiet) return;
      error = e instanceof Error ? e.message : 'Failed to load the changes';
    } finally {
      if (current === sequence) loading = false;
    }
  }

  $effect(() => {
    const org = $currentOrganization?.id;
    const from = sourceId;
    if (!browser || !org) return;
    untrack(() => load(org, from));
  });

  let changeSequence = 0;

  async function loadChanges(organizationId: string, runId: string) {
    const current = ++changeSequence;
    changesLoading = true;
    changesError = '';
    opened = {};
    try {
      const res = await sourcesAPI.changes(runId, {
        organizationId,
        kind,
        limit: PAGE_SIZE,
        offset: (pageNumber - 1) * PAGE_SIZE,
      });
      if (current !== changeSequence) return;
      changes = res.changes;
      total = res.total;
    } catch (e) {
      if (current !== changeSequence) return;
      changesError = e instanceof Error ? e.message : 'Failed to load the changes';
    } finally {
      if (current === changeSequence) changesLoading = false;
    }
  }

  const runKey = $derived(run ? `${run.id}:${run.state}` : '');

  $effect(() => {
    const org = $currentOrganization?.id;
    const key = runKey;
    kind;
    pageNumber;
    if (!browser || !org || !key) return;
    untrack(() => loadChanges(org, key.split(':')[0]));
  });

  function setParams(patch: Record<string, string>) {
    const params = new URLSearchParams(page.url.searchParams);
    for (const [key, value] of Object.entries(patch)) {
      if (value) params.set(key, value);
      else params.delete(key);
    }
    goto(`?${params.toString()}`, { replaceState: true, keepFocus: true, noScroll: true });
  }

  async function toggle(change: SyncChange) {
    const org = $currentOrganization?.id;
    if (!org || !run) return;
    if (opened[change.id]) {
      delete opened[change.id];
      return;
    }
    opened[change.id] = 'loading';
    try {
      const res = await sourcesAPI.change(run.id, change.id, org);
      if (opened[change.id]) opened[change.id] = res.change;
    } catch (e) {
      opened[change.id] = e instanceof Error ? e.message : 'Could not load the rule text';
    }
  }

  async function decide() {
    const org = $currentOrganization?.id;
    const decision = confirming;
    if (!org || !run || !decision) return;
    try {
      await sourcesAPI.decide(run.id, org, decision);
      toastStore.success(
        decision === 'accept'
          ? 'Accepted. The changes are applied in a few seconds.'
          : 'Dismissed. Nothing changes.',
      );
    } catch (e) {
      // Decided or replaced by someone else: show what is there now.
      toastStore.error(e instanceof Error ? e.message : 'Could not save the decision');
    }
    await load(org, sourceId, true);
  }

  const STATE_LABELS = { applied: 'applied', waiting: 'waiting', dismissed: 'dismissed', replaced: 'replaced by a newer one' };

  // svelte-check sees two copies of the Snippet type.
  const asSnippet = (s: unknown) => s as Snippet;

  let list = $state<HTMLElement | null>(null);
</script>

<svelte:head>
  <title>Changes from {sourceName} - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <SecurityHeader
    section="sources"
    title="Changes from {sourceName}"
    description="What each sync changes in your rules."
    breadcrumbs={[
      { label: 'Rules', href: '/dashboard/security/rules' },
      { label: 'Sources', href: '/dashboard/security/rules/sources' },
      { label: sourceName },
    ]}
  />

  {#if error}
    <EmptyState variant="error" title="Could not load the changes" description={error}>
      {#snippet actions()}
        <Button variant="outline" onclick={() => $currentOrganization && load($currentOrganization.id, sourceId)}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else if loading}
    <PageSkeleton label="Loading changes" rows={3} rowClass="h-40" />
  {:else if !run}
    <EmptyState variant="no-data" title="No syncs yet" description="The changes of each sync show up here.">
      {#snippet actions()}
        <Button variant="outline" href="/dashboard/security/rules/sources">Back to rule sources</Button>
      {/snippet}
    </EmptyState>
  {:else}
    <div class="space-y-4">
      {#if source}
        <section class="rounded-lg border bg-card p-4" aria-label="Status of the source">
          <SourceStatusLine {source} paused={'enabled' in source && !source.enabled} />
        </section>
      {/if}

      <ListFilters>
        <SelectField
          aria-label="Sync"
          class="h-9 w-auto max-md:h-11 max-md:w-full"
          value={run.id}
          onValueChange={(v) => setParams({ run: v, page: '' })}
          options={runs.map((r) => ({
            value: r.id,
            label: `${formatDateTime(r.startedAt)}, ${r.commitHash ? `${shortCommit(r.commitHash)}, ` : ''}${r.success ? STATE_LABELS[r.state] : 'failed'}`,
          }))}
        />
        <SelectField
          aria-label="Show"
          class="h-9 w-auto max-md:h-11 max-md:w-full"
          value={kind ?? ''}
          onValueChange={(v) => setParams({ kind: v, page: '' })}
          options={[
            { value: '', label: 'Every change' },
            ...Object.entries(CHANGE_KINDS).map(([value, k]) => ({ value, label: k.label })),
          ]}
        />
      </ListFilters>

      <ListPanel label="Changes" title={countSummary(run)} notices={asSnippet(about)}>
        {#if changesError}
          <EmptyState variant="error" title="Could not load the changes" description={changesError}>
            {#snippet actions()}
              <Button variant="outline" size="sm" onclick={() => $currentOrganization && run && loadChanges($currentOrganization.id, run.id)}>Retry</Button>
            {/snippet}
          </EmptyState>
        {:else if changesLoading && changes.length === 0}
          <div class="space-y-2" aria-busy="true">
            <span role="status" class="sr-only">Loading</span>
            {#each [1, 2, 3, 4] as row (row)}<Skeleton class="w-full" height="3.5rem" />{/each}
          </div>
        {:else if changes.length === 0}
          <EmptyState
            variant={kind ? 'no-results' : 'no-data'}
            title={kind ? 'Nothing matches this choice' : 'This sync changed nothing'}
            description={kind ? 'Choose another kind of change.' : 'Your rules were already as they are in the source.'}
          />
        {:else}
          <ListKeys {list} />
          <ul bind:this={list} class="divide-y divide-border rounded-md border" aria-busy={changesLoading}>
            {#each changes as change (change.id)}
              {@const detail = opened[change.id]}
              {@const name = change.title ?? change.path}
              <li data-list-row class="px-3 py-2 text-sm">
                <div class="flex flex-wrap items-start gap-x-3 gap-y-1">
                  <span class="w-24 shrink-0 pt-px"><span class="rounded-full border px-2 py-0.5 text-xs font-medium">{CHANGE_KINDS[change.kind].label}</span></span>
                  <div class="min-w-0 flex-1 basis-60">
                    {#if change.ruleId}
                      <a href="/dashboard/security/rules/{change.ruleId}" class="break-words font-medium hover:underline">{name}</a>
                    {:else}
                      <span class="break-words font-medium">{name}</span>
                    {/if}
                    <p class="text-xs text-muted-foreground">{run.state === 'applied' ? CHANGE_KINDS[change.kind].done : CHANGE_KINDS[change.kind].waiting}</p>
                    {#if change.message}<p class="break-words text-xs">{change.message}</p>{/if}
                    <p class="break-all font-mono text-xs text-muted-foreground">
                      {change.previousPath ? `${change.previousPath} to ` : ''}{change.path}
                    </p>
                  </div>
                  <Button data-list-open variant="link" size="sm" class="h-auto p-0 max-md:min-h-11" aria-expanded={!!detail} aria-label="{detail ? 'Hide' : 'Show'} the difference for {name}" onclick={() => toggle(change)}>
                    {detail ? 'Hide' : 'Show difference'}
                  </Button>
                </div>
                {#if detail === 'loading'}
                  <p role="status" class="mt-2 flex items-center gap-2 text-muted-foreground"><Spinner size="sm" /> Loading the rule</p>
                {:else if typeof detail === 'string'}
                  <p role="alert" class="mt-2 text-destructive-text">{detail}</p>
                {:else if detail}
                  <div class="mt-2"><YamlDiff before={detail.beforeYaml} after={detail.afterYaml} /></div>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
        {#snippet footer()}
          {#if !changesError}
            <Pagination page={pageNumber} pageSize={PAGE_SIZE} {total} onPageChange={(p) => setParams({ page: p > 1 ? String(p) : '' })} />
          {/if}
        {/snippet}
      </ListPanel>
    </div>
  {/if}
</div>

{#snippet about()}
  {#if run}
    <div class="space-y-2 text-sm">
      {#if run.applying}
        <p role="status" class="flex items-center gap-2"><Spinner size="sm" /> Accepted. Being applied now.</p>
      {:else if waiting && source}
        <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <p class="min-w-0 flex-1 basis-72">{whyWaiting(source, run)}</p>
          {#if canManage}
            <div class="flex flex-wrap gap-2 max-md:w-full">
              <Button size="sm" class="max-md:h-11 max-md:flex-1" onclick={() => (confirming = 'accept')}>Accept changes</Button>
              <Button size="sm" class="max-md:h-11 max-md:flex-1" variant="outline" onclick={() => (confirming = 'dismiss')}>Dismiss</Button>
            </div>
          {:else}
            <p class="text-muted-foreground">An owner or admin accepts or dismisses them.</p>
          {/if}
        </div>
      {:else if run.state === 'dismissed'}
        <p>These changes were dismissed: nothing was changed.</p>
      {:else if run.state === 'replaced'}
        <p>A newer sync replaced these changes before anyone decided.</p>
      {:else if !run.success}
        <p>This sync failed: the rules stayed as they were.</p>
      {:else}
        <p>These changes are applied.</p>
      {/if}
      {#if run.commitHash}
        <p class="text-xs text-muted-foreground">
          {sourceId === 'sigmahq' ? 'Release' : 'Commit'}
          <span class="break-all font-mono" title={run.commitHash}>{shortCommit(run.commitHash)}</span>{#if run.previousCommit && run.previousCommit !== run.commitHash}, before it
            <span class="break-all font-mono" title={run.previousCommit}>{shortCommit(run.previousCommit)}</span>{/if}.
        </p>
      {/if}
    </div>
  {/if}
{/snippet}

<ConfirmDialog
  bind:open={() => confirming !== null, (v) => !v && (confirming = null)}
  title={confirming === 'accept' ? 'Accept changes' : 'Dismiss changes'}
  description={!run
    ? ''
    : confirming === 'accept'
      ? `${countSummary(run)}. Removed rules are switched off, not deleted.`
      : `Nothing changes. They are proposed again only when the source changes or you ask for a sync.`}
  confirmLabel={confirming === 'accept' ? 'Accept' : 'Dismiss'}
  destructive={confirming === 'accept' && !!run && run.removed > 0}
  onConfirm={decide}
/>
