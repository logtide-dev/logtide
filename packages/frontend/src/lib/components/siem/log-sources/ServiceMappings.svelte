<script lang="ts">
  import type { Snippet } from 'svelte';
  import {
    sigmaTuningAPI,
    type LogsourceMapping,
    type MappingSuggestion,
  } from '$lib/api/sigma-tuning';
  import { toastStore } from '$lib/stores/toast';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import Spinner from '$lib/components/Spinner.svelte';
  import { describeLogsource } from '../shared/plain-logsource';
  import MappingDialog from './MappingDialog.svelte';

  interface Props {
    organizationId: string;
    projects: Array<{ id: string; name: string }>;
    /** Owners and admins change mappings; members only read them. */
    canManage: boolean;
  }

  let { organizationId, projects, canManage }: Props = $props();

  let mappings = $state<LogsourceMapping[]>([]);
  let loading = $state(true);
  let error = $state('');
  let suggestions = $state<MappingSuggestion[]>([]);
  /** False when some services could not be looked at in time. */
  let allLookedAt = $state(true);
  let suggesting = $state(false);
  let suggestionError = $state('');
  let selected = $state<string[]>([]);
  let dialogOpen = $state(false);
  let suggestion = $state<MappingSuggestion | null>(null);
  let removeOpen = $state(false);
  let toRemove = $state<LogsourceMapping[]>([]);

  let sequence = 0;
  let suggestionSequence = 0;

  async function load(org: string) {
    const current = ++sequence;
    loading = true;
    error = '';
    try {
      const res = await sigmaTuningAPI.listMappings(org);
      if (current !== sequence) return;
      mappings = res.mappings;
      selected = selected.filter((id) => mappings.some((m) => m.id === id));
    } catch (e) {
      if (current !== sequence) return;
      error = e instanceof Error ? e.message : 'Failed to load log sources';
    } finally {
      if (current === sequence) loading = false;
    }
  }

  async function loadSuggestions(org: string) {
    const current = ++suggestionSequence;
    suggesting = true;
    suggestionError = '';
    try {
      const res = await sigmaTuningAPI.suggestions(org);
      if (current === suggestionSequence) {
        suggestions = res.suggestions;
        allLookedAt = res.complete !== false;
      }
    } catch (e) {
      if (current === suggestionSequence) {
        suggestionError = e instanceof Error ? e.message : 'Failed to look for suggestions';
      }
    } finally {
      if (current === suggestionSequence) suggesting = false;
    }
  }

  $effect(() => {
    const org = organizationId;
    mappings = [];
    suggestions = [];
    selected = [];
    load(org);
    if (canManage) loadSuggestions(org);
  });

  function reload() {
    load(organizationId);
    if (canManage) loadSuggestions(organizationId);
  }

  const projectName = (id: string | null) =>
    id ? (projects.find((p) => p.id === id)?.name ?? 'Unknown project') : 'All projects';
  const isQuiet = (m: LogsourceMapping) => !!m.quietUntil && new Date(m.quietUntil).getTime() > Date.now();
  const count = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'mapping' : 'mappings'}`;

  function saved(ids: string[]) {
    const org = organizationId;
    if (ids.length === 0) toastStore.info('These log sources were already there');
    else {
      toastStore.successWithAction(
        `${count(ids.length)} added. Rules are being compared with your logs again.`,
        { label: 'Undo', onClick: () => removeIds(org, ids) },
        10_000,
      );
    }
    reload();
  }

  async function removeIds(org: string, ids: string[]) {
    try {
      for (const id of ids) await sigmaTuningAPI.deleteMapping(id, org);
      toastStore.success(`${count(ids.length)} removed`);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not undo');
    }
    reload();
  }

  async function endQuiet(m: LogsourceMapping) {
    try {
      await sigmaTuningAPI.endQuiet(m.id, organizationId);
      toastStore.success('Quiet period ended. These rules now open incidents and notify.');
      await load(organizationId);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not end the quiet period');
    }
  }

  /** Puts removed mappings back, with what was left of their quiet period. */
  async function restore(org: string, removed: LogsourceMapping[]) {
    try {
      for (const m of removed) {
        const left = m.quietUntil ? Math.ceil((new Date(m.quietUntil).getTime() - Date.now()) / 3_600_000) : 0;
        await sigmaTuningAPI.createMappings({
          organizationId: org,
          projectId: m.projectId,
          servicePattern: m.servicePattern,
          targets: [{ product: m.product, category: m.category, service: m.service }],
          quietHours: Math.min(24, Math.max(0, left)),
        });
      }
      toastStore.success(`${count(removed.length)} put back`);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not put everything back');
    }
    reload();
  }

  async function remove() {
    const org = organizationId;
    const removed: LogsourceMapping[] = [];
    try {
      for (const m of toRemove) {
        await sigmaTuningAPI.deleteMapping(m.id, org);
        removed.push(m);
      }
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not remove everything');
    }
    if (removed.length > 0) {
      toastStore.successWithAction(
        `${count(removed.length)} removed`,
        { label: 'Undo', onClick: () => restore(org, removed) },
        10_000,
      );
    }
    selected = [];
    reload();
  }

  function askRemove(list: LogsourceMapping[]) {
    toRemove = list;
    removeOpen = true;
  }

  function review(next: MappingSuggestion | null) {
    suggestion = next;
    dialogOpen = true;
  }

  const snip = (s: unknown) => s as Snippet<[LogsourceMapping]>;
  const columns = $derived.by<DataTableColumn<LogsourceMapping>[]>(() => [
    { key: 'service', header: 'Service', cell: snip(serviceCell) },
    { key: 'sends', header: 'Sends', cell: snip(sendsCell) },
    { key: 'project', header: 'Project', cell: snip(projectCell) },
    { key: 'quiet', header: 'Alerts', cell: snip(quietCell) },
    ...(canManage ? [{ key: 'actions', header: '', class: 'w-10', cell: snip(actionsCell) }] : []),
  ]);
</script>

{#snippet serviceCell(m: LogsourceMapping)}
  <span class="break-all font-mono text-sm">{m.servicePattern}</span>
{/snippet}
{#snippet sendsCell(m: LogsourceMapping)}
  <span class="text-sm">{describeLogsource(m)}</span>
{/snippet}
{#snippet projectCell(m: LogsourceMapping)}
  <span class="text-sm">{projectName(m.projectId)}</span>
{/snippet}
{#snippet quietCell(m: LogsourceMapping)}
  {#if isQuiet(m)}
    <div class="flex flex-wrap items-center gap-2 text-sm">
      <span>Quiet until <Timestamp value={m.quietUntil!} precision="minute" /></span>
      {#if canManage}
        <Button variant="link" size="sm" class="h-auto p-0" aria-label="End quiet period for {m.servicePattern}, {describeLogsource(m)}" onclick={() => endQuiet(m)}>
          End now
        </Button>
      {/if}
    </div>
  {:else}
    <span class="text-sm text-muted-foreground">On</span>
  {/if}
{/snippet}
{#snippet actionsCell(m: LogsourceMapping)}
  <Button variant="ghost" size="sm" aria-label="Remove {m.servicePattern}, {describeLogsource(m)}" onclick={() => askRemove([m])}>
    Remove
  </Button>
{/snippet}
{#snippet mobileRow(m: LogsourceMapping)}
  <div class="space-y-1">
    {@render serviceCell(m)}
    <p>{@render sendsCell(m)} <span class="text-xs text-muted-foreground">({projectName(m.projectId)})</span></p>
    {@render quietCell(m)}
    {#if canManage}{@render actionsCell(m)}{/if}
  </div>
{/snippet}

<div class="space-y-10">
  {#if canManage}
    <section aria-labelledby="suggestions-title" class="space-y-3">
      <h2 id="suggestions-title" class="text-lg font-semibold">Suggestions</h2>
      <p class="text-sm text-muted-foreground">
        LogTide recognizes common sources in the logs of the last 7 days. Nothing applies until you confirm it.
      </p>
      {#if suggesting}
        <p role="status" class="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner size="sm" /> Looking at your services
        </p>
      {:else if suggestionError}
        <EmptyState variant="error" title="Could not look for suggestions" description={suggestionError}>
          {#snippet actions()}
            <Button variant="outline" onclick={() => loadSuggestions(organizationId)}>Retry</Button>
          {/snippet}
        </EmptyState>
      {:else if suggestions.length === 0}
        <p class="rounded-lg border px-4 py-6 text-center text-sm text-muted-foreground">No suggestions</p>
      {:else}
        <ul class="divide-y rounded-lg border bg-card">
          {#each suggestions as s (s.service)}
            <li class="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div class="min-w-0">
                <p class="break-all font-mono text-sm">{s.service}</p>
                <p class="text-sm text-muted-foreground">
                  Looks like {s.targets.map(describeLogsource).join(' and ')}
                </p>
              </div>
              <Button variant="outline" class="max-md:w-full" aria-label="Review and confirm {s.service}" onclick={() => review(s)}>
                Review and confirm
              </Button>
            </li>
          {/each}
        </ul>
      {/if}
      {#if !suggesting && !suggestionError && !allLookedAt}
        <p role="status" class="text-sm text-muted-foreground">
          Not every service could be looked at in time. LogTide goes on in the background: more suggestions may appear here later.
        </p>
      {/if}
    </section>
  {/if}

  <section aria-labelledby="mappings-title" class="space-y-3">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h2 id="mappings-title" class="text-lg font-semibold">Confirmed log sources</h2>
      {#if canManage}
        <Button variant="outline" onclick={() => review(null)}>Add log source</Button>
      {/if}
    </div>
    {#if canManage && selected.length > 0}
      <div class="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/50 px-3 py-2" role="region" aria-label="Bulk actions">
        <span class="text-sm">{selected.length.toLocaleString('en-US')} selected</span>
        <Button size="sm" variant="destructive" onclick={() => askRemove(mappings.filter((m) => selected.includes(m.id)))}>
          Remove
        </Button>
        <Button size="sm" variant="ghost" onclick={() => (selected = [])}>Clear selection</Button>
      </div>
    {/if}
    {#if error}
      <EmptyState variant="error" title="Could not load log sources" description={error}>
        {#snippet actions()}
          <Button variant="outline" onclick={() => load(organizationId)}>Retry</Button>
        {/snippet}
      </EmptyState>
    {:else}
      <DataTable
        {columns}
        rows={mappings}
        rowKey={(m: LogsourceMapping) => m.id}
        rowLabel={(m: LogsourceMapping) => `${m.servicePattern}, ${describeLogsource(m)}`}
        {loading}
        selectable={canManage}
        bind:selected
        mobileRow={snip(mobileRow)}
      >
        {#snippet empty()}
          No log sources confirmed yet. Rules still match logs that name their own product or service.
        {/snippet}
      </DataTable>
    {/if}
  </section>
</div>

<MappingDialog bind:open={dialogOpen} {organizationId} {projects} {suggestion} onSaved={saved} />

<ConfirmDialog
  bind:open={removeOpen}
  title="Remove log sources"
  description="Remove {count(toRemove.length)}? Rules that need them stop reading those services."
  confirmLabel="Remove"
  onConfirm={remove}
/>
