<script lang="ts">
  import ListKeys from '$lib/components/app/ListKeys.svelte';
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
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import RowMenu from '../shared/RowMenu.svelte';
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

  /** The main action of the page, in its header. */
  export function add() {
    review(null);
  }

  const nameOf = (m: LogsourceMapping) => `${m.servicePattern}, ${describeLogsource(m)}`;

  const snip = (s: unknown) => s as Snippet<[LogsourceMapping]>;
  // svelte-check sees two copies of the Snippet type.
  const asSnippet = (s: unknown) => s as Snippet;
  const columns = $derived.by<DataTableColumn<LogsourceMapping>[]>(() => [
    { key: 'service', header: 'Service', class: 'w-full max-w-0 min-w-52', cell: snip(serviceCell) },
    { key: 'project', header: 'Project', class: 'whitespace-nowrap max-lg:hidden', cell: snip(projectCell) },
    { key: 'quiet', header: 'Alerts', class: 'whitespace-nowrap', cell: snip(quietCell) },
    ...(canManage ? [{ key: 'actions', header: '', class: 'w-10', cell: snip(actionsCell) }] : []),
  ]);
  const selecting = $derived(canManage && selected.length > 0);

  let list = $state<HTMLElement | null>(null);
</script>

{#snippet serviceCell(m: LogsourceMapping)}
  <p class="truncate font-mono text-sm font-medium max-md:whitespace-normal max-md:break-all" title={m.servicePattern}>{m.servicePattern}</p>
  <p class="truncate text-xs text-muted-foreground max-md:whitespace-normal" title={describeLogsource(m)}>Sends {describeLogsource(m)}</p>
{/snippet}
{#snippet projectCell(m: LogsourceMapping)}{projectName(m.projectId)}{/snippet}
{#snippet quietCell(m: LogsourceMapping)}
  {#if isQuiet(m)}
    Quiet until <Timestamp value={m.quietUntil!} precision="minute" />
  {:else}
    <span class="text-muted-foreground">On</span>
  {/if}
{/snippet}
{#snippet actionsCell(m: LogsourceMapping)}
  <RowMenu
    name={nameOf(m)}
    actions={[
      ...(isQuiet(m) ? [{ label: 'End the quiet period now', onSelect: () => endQuiet(m) }] : []),
      { label: 'Remove', destructive: true, onSelect: () => askRemove([m]) },
    ]}
  />
{/snippet}
{#snippet mobileRow(m: LogsourceMapping)}
  <div class="flex items-start gap-2 text-sm">
    <div class="min-w-0 flex-1 space-y-1">
      {@render serviceCell(m)}
      <p class="text-xs text-muted-foreground">{projectName(m.projectId)} · Alerts: {@render quietCell(m)}</p>
    </div>
    {#if canManage}{@render actionsCell(m)}{/if}
  </div>
{/snippet}

{#snippet suggestionsTitle()}<h2 class="font-medium">Waiting for you to confirm</h2>{/snippet}
{#snippet mappingsTitle()}
  <h2 class="font-medium tabular-nums">
    {selecting ? `${selected.length.toLocaleString('en-US')} selected` : `Confirmed${loading && mappings.length === 0 ? '' : `: ${mappings.length.toLocaleString('en-US')}`}`}
  </h2>
{/snippet}
{#snippet notAll()}
  <p role="status" class="text-sm">
    Not every service could be looked at in time. LogTide goes on in the background: more suggestions may appear here later.
  </p>
{/snippet}

<div class="space-y-4">
  {#if canManage}
    <ListPanel
      label="Suggestions"
      heading={asSnippet(suggestionsTitle)}
      note="Recognized in the logs of the last 7 days. Nothing applies until you confirm it."
      notices={!suggesting && !suggestionError && !allLookedAt ? asSnippet(notAll) : undefined}
    >
      {#if suggesting && suggestions.length === 0}
        <div class="space-y-2" aria-busy="true">
          <span role="status" class="sr-only">Looking at your services</span>
          <Skeleton height="2.75rem" width="100%" />
        </div>
      {:else if suggestionError}
        <EmptyState variant="error" title="Could not look for suggestions" description={suggestionError}>
          {#snippet actions()}
            <Button variant="outline" size="sm" onclick={() => loadSuggestions(organizationId)}>Retry</Button>
          {/snippet}
        </EmptyState>
      {:else if suggestions.length === 0}
        <p class="flex min-h-11 items-center px-1 text-sm text-muted-foreground">Nothing to confirm. New services are looked at on their own.</p>
      {:else}
        <ListKeys {list} />
        <ul bind:this={list} class="divide-y divide-border rounded-md border">
          {#each suggestions as s (s.service)}
            <li data-list-row class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-1.5">
              <div class="min-w-0 flex-1 basis-52">
                <p class="break-all font-mono text-sm font-medium">{s.service}</p>
                <p class="text-xs text-muted-foreground">Looks like {s.targets.map(describeLogsource).join(' and ')}</p>
              </div>
              <Button data-list-open variant="outline" size="sm" class="max-md:h-11 max-md:w-full" aria-label="Review and confirm {s.service}" onclick={() => review(s)}>
                Review and confirm
              </Button>
            </li>
          {/each}
        </ul>
      {/if}
    </ListPanel>
  {/if}

  <ListPanel
    label="Confirmed log sources"
    heading={asSnippet(mappingsTitle)}
    note={selecting ? undefined : canManage ? 'Rules read these services' : 'Only owners and admins can change log sources'}
    controls={selecting ? asSnippet(bulk) : undefined}
  >
    {#if error}
      <EmptyState variant="error" title="Could not load log sources" description={error}>
        {#snippet actions()}
          <Button variant="outline" size="sm" onclick={() => load(organizationId)}>Retry</Button>
        {/snippet}
      </EmptyState>
    {:else if !loading && mappings.length === 0}
      <EmptyState
        variant="setup"
        title="No log source confirmed yet"
        description="Tell LogTide what a service sends, for example that nginx writes web server logs, and the rules for it start to look there. Rules still match logs that name their own product or service."
      >
        {#snippet actions()}
          {#if canManage}<Button variant="outline" size="sm" onclick={add}>Choose a service</Button>{/if}
        {/snippet}
      </EmptyState>
    {:else}
      <DataTable
        {columns}
        rows={mappings}
        rowKey={(m: LogsourceMapping) => m.id}
        rowLabel={nameOf}
        loading={loading && mappings.length === 0}
        selectable={canManage}
        bind:selected
        mobileRow={snip(mobileRow)}
      />
    {/if}
  </ListPanel>
</div>

{#snippet bulk()}
  <div class="flex flex-wrap items-center gap-2" role="region" aria-label="Bulk actions">
    <Button size="sm" variant="destructive" class="max-md:h-11" onclick={() => askRemove(mappings.filter((m) => selected.includes(m.id)))}>Remove</Button>
    <Button size="sm" variant="ghost" class="max-md:h-11" onclick={() => (selected = [])}>Clear selection</Button>
  </div>
{/snippet}

<MappingDialog bind:open={dialogOpen} {organizationId} {projects} {suggestion} onSaved={saved} />

<ConfirmDialog
  bind:open={removeOpen}
  title="Remove log sources"
  description="Remove {count(toRemove.length)}? Rules that need them stop reading those services."
  confirmLabel="Remove"
  onConfirm={remove}
/>
