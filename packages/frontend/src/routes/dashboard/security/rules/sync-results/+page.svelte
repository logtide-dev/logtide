<script lang="ts">
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { toastStore } from '$lib/stores/toast';
  import { sigmaTuningAPI, type SyncEntry, type SyncEntryStatus, type SyncRun } from '$lib/api/sigma-tuning';
  import { formatDateTime } from '$lib/utils/datetime';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { SelectField } from '$lib/components/ui/select';
  import Spinner from '$lib/components/Spinner.svelte';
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
  let text = $state('');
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

  $effect(() => {
    text = search;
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
</script>

<svelte:head>
  <title>Sync results - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <PageHeader
    title="Sync results"
    description="What each sync from SigmaHQ brought in, and what it could not."
    appliesTo="organization"
    breadcrumbs={[
      { label: 'Security', href: '/dashboard/security' },
      { label: 'Detection rules', href: '/dashboard/security/rules' },
      { label: 'Sync results' },
    ]}
  >
    {#snippet actions()}
      <Button variant="outline" href="/dashboard/security/rules?readiness=not_supported">
        All rules that cannot run
      </Button>
    {/snippet}
  </PageHeader>

  {#if runsError}
    <EmptyState variant="error" title="Could not load sync results" description={runsError}>
      {#snippet actions()}
        <Button variant="outline" onclick={() => $currentOrganization && loadRuns($currentOrganization.id)}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else if runsLoading}
    <p role="status" class="flex items-center gap-2 text-sm text-muted-foreground"><Spinner size="sm" /> Loading sync results</p>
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
      <div class="flex flex-wrap items-center gap-3">
        <SelectField
          aria-label="Sync"
          class="h-10 w-auto max-md:w-full"
          value={run.id}
          onValueChange={(v) => setParams({ run: v, page: '' })}
          options={runs.map((r) => ({
            value: r.id,
            label: `${formatDateTime(r.startedAt)}${r.success ? '' : ' (failed)'}`,
          }))}
        />
        <SelectField
          aria-label="Show"
          class="h-10 w-auto max-md:w-full"
          value={status ?? ''}
          onValueChange={(v) => setParams({ status: v, page: '' })}
          options={[
            { value: '', label: 'Everything' },
            { value: 'error', label: 'Errors' },
            { value: 'warning', label: 'Warnings' },
            { value: 'unsupported', label: 'Rules that cannot run' },
          ]}
        />
        <form
          class="flex gap-2 max-md:w-full"
          onsubmit={(e) => {
            e.preventDefault();
            setParams({ q: text.trim(), page: '' });
          }}
        >
          <Input type="search" aria-label="Search the result" placeholder="Search" maxlength={100} bind:value={text} />
          <Button type="submit" variant="outline">Search</Button>
        </form>
        <Button variant="outline" class="max-md:w-full" disabled={downloading || total === 0} onclick={download}>
          <Download aria-hidden="true" />
          Download CSV
        </Button>
      </div>

      <dl class="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
        <div class="rounded-lg border bg-card px-4 py-3">
          <dt class="text-muted-foreground">Imported</dt>
          <dd class="text-lg font-semibold tabular-nums">{number(run.imported)}</dd>
        </div>
        <div class="rounded-lg border bg-card px-4 py-3">
          <dt class="text-muted-foreground">Skipped</dt>
          <dd class="text-lg font-semibold tabular-nums">{number(run.skipped)}</dd>
        </div>
        <div class="rounded-lg border bg-card px-4 py-3">
          <dt class="text-muted-foreground">Failed</dt>
          <dd class="text-lg font-semibold tabular-nums">{number(run.failed)}</dd>
        </div>
        <div class="rounded-lg border bg-card px-4 py-3">
          <dt class="text-muted-foreground">Cannot run, left off</dt>
          <dd class="text-lg font-semibold tabular-nums">{number(run.unsupported)}</dd>
        </div>
      </dl>

      {#if error}
        <EmptyState variant="error" title="Could not load the result" description={error}>
          {#snippet actions()}
            <Button variant="outline" onclick={() => $currentOrganization && run && loadEntries($currentOrganization.id, run.id)}>Retry</Button>
          {/snippet}
        </EmptyState>
      {:else if loading}
        <p role="status" class="flex items-center gap-2 text-sm text-muted-foreground"><Spinner size="sm" /> Loading</p>
      {:else if entries.length === 0}
        <p class="rounded-lg border px-4 py-6 text-center text-sm text-muted-foreground">
          {status || search ? 'Nothing matches this choice' : 'This sync had no errors or warnings'}
        </p>
      {:else}
        <ul class="divide-y rounded-lg border bg-card">
          {#each entries as entry, i (i)}
            <li class="space-y-1 px-4 py-3 text-sm">
              <div class="flex flex-wrap items-center gap-2">
                <span class="rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium">
                  {LABELS[entry.status]}
                </span>
                {#if entry.sigmaRuleId}
                  <a href="/dashboard/security/rules/{entry.sigmaRuleId}" class="font-medium hover:underline">
                    {entry.title ?? entry.rule}
                  </a>
                {:else}
                  <span class="font-medium">{entry.title ?? entry.rule}</span>
                {/if}
              </div>
              <p class="break-words">{entry.message}</p>
              {#if entry.title && entry.rule !== entry.title}
                <p class="break-all font-mono text-xs text-muted-foreground">{entry.rule}</p>
              {/if}
            </li>
          {/each}
        </ul>
        <Pagination page={pageNumber} pageSize={PAGE_SIZE} {total} onPageChange={(p) => setParams({ page: p > 1 ? String(p) : '' })} />
      {/if}
    </div>
  {/if}
</div>
