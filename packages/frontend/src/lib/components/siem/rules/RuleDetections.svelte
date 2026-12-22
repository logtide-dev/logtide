<!-- What a rule found lately, in the rows of the Detections page, read in the same side panel. -->
<script lang="ts">
  import { tick, untrack, type Snippet } from 'svelte';
  import { goto } from '$app/navigation';
  import type { DetectionEvent, DetectionGroup, IncidentListItem } from '@logtide/shared';
  import { detectionsAPI } from '$lib/api/detections';
  import { projectsAPI } from '$lib/api/projects';
  import { toastStore } from '$lib/stores/toast';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import DetectionPanel from '$lib/components/siem/detections/DetectionPanel.svelte';
  import SelectionActions from '$lib/components/siem/detections/SelectionActions.svelte';
  import { rememberTrail } from '$lib/components/siem/detections/detection-trail';
  import { count, detectionHref, detectionsHref, ENTITY_LABEL, entityText, groupKey, groupRef } from '$lib/components/siem/detections/detections-model';

  interface Props {
    organizationId: string;
    ruleId: string;
    canManage: boolean;
    /** What the rule finds now is made in test: shown first. */
    inTest: boolean;
    /** Given to owners and admins: keeps a log as a sample of the rule. */
    onSample?: (detection: DetectionEvent, shouldMatch: boolean) => void;
    /** Read by the refresh button of the page. */
    busy?: boolean;
  }

  let { organizationId, ruleId, canManage, inTest, onSample, busy = $bindable(false) }: Props = $props();

  const SIZE = 20;
  const DAYS = 7;

  let rows = $state.raw<DetectionGroup[]>([]);
  let total = $state(0);
  let pageNumber = $state(1);
  let loading = $state(true);
  let error = $state('');
  /** What somebody chose to see; until then, the kind the rule is making. */
  let chosen = $state<boolean | null>(null);
  let projects = $state.raw<{ id: string; name: string }[]>([]);
  let period = $state.raw({ from: '' });
  let openRow = $state.raw<DetectionGroup | null>(null);
  let action = $state<'create' | 'add' | null>(null);
  let target = $state.raw<DetectionGroup | null>(null);
  let sequence = 0;

  const test = $derived(chosen ?? inTest);

  async function load(quiet = false) {
    if (quiet && loading) return;
    const current = ++sequence;
    if (!quiet) loading = true;
    busy = true;
    const from = new Date(Date.now() - DAYS * 86_400_000).toISOString();
    try {
      const result = await detectionsAPI.groups({
        organizationId,
        ruleIds: [ruleId],
        test,
        from,
        limit: SIZE,
        offset: (pageNumber - 1) * SIZE,
      });
      if (current !== sequence) return;
      period = { from };
      rows = result.groups;
      total = result.total;
      error = '';
      const key = openRow && groupKey(openRow);
      if (key) openRow = rows.find((r) => groupKey(r) === key) ?? openRow;
    } catch (e) {
      if (current !== sequence || quiet) return;
      rows = [];
      total = 0;
      error = e instanceof Error ? e.message : 'Failed to load the detections';
    } finally {
      if (current === sequence) {
        loading = false;
        busy = false;
      }
    }
  }

  /** The page on screen again; a tick says nothing when it fails. */
  export const reload = (quiet: boolean) => load(quiet);

  // Another rule or another kind starts from the first page.
  $effect(() => {
    void ruleId;
    void organizationId;
    void test;
    untrack(() => {
      pageNumber = 1;
      openRow = null;
      rows = [];
      void load();
    });
  });

  $effect(() => {
    projectsAPI
      .getProjects(organizationId)
      .then((r) => (projects = r.projects))
      .catch(() => {});
  });

  const projectName = (id: string | null) => (id ? (projects.find((p) => p.id === id)?.name ?? 'Unknown project') : 'No project');
  const who = (g: DetectionGroup) => (g.entity && g.entity.type !== 'service' ? g.entity : null);

  const index = $derived.by(() => {
    if (!openRow) return -1;
    const key = groupKey(openRow);
    return rows.findIndex((r) => groupKey(r) === key);
  });

  const linkOf = (id: string) =>
    [...document.querySelectorAll<HTMLElement>('[data-detection]')].find((el) => el.dataset.detection === id) ?? null;
  let lastOpen: string | null = null;

  function show(g: DetectionGroup) {
    openRow = g;
    lastOpen = g.latestDetectionId;
  }

  function step(delta: 1 | -1) {
    const next = rows[index + delta];
    if (index < 0 || !next) return;
    show(next);
    void tick().then(() => linkOf(next.latestDetectionId)?.scrollIntoView?.({ block: 'nearest' }));
  }

  function focusRow(): boolean {
    const link = lastOpen ? linkOf(lastOpen) : null;
    link?.focus();
    return !!link;
  }

  function changed() {
    openRow = null;
    void load(true);
  }

  function done(incident: IncidentListItem, what: 'create' | 'add') {
    if (what === 'create') void goto(`/dashboard/incidents/${incident.id}`);
    else changed();
  }

  const snip = (s: unknown) => s as Snippet<[DetectionGroup]>;
  const columns = $derived.by<DataTableColumn<DetectionGroup>[]>(() => [
    { key: 'who', header: 'Who', class: 'w-full max-w-0 min-w-48', cell: snip(whoCell) },
    { key: 'service', header: 'Service', cell: snip(serviceCell) },
    { key: 'count', header: 'Count', class: 'text-right tabular-nums', cell: snip(countCell) },
    { key: 'last', header: 'Last seen', class: 'whitespace-nowrap', cell: snip(lastCell) },
    ...(test ? [] : [{ key: 'incident', header: 'Incident', class: 'whitespace-nowrap', cell: snip(incidentCell) }]),
  ]);
</script>

<!-- A real link, so that it opens in a new tab too; a plain click opens the panel here. -->
{#snippet rowLink(g: DetectionGroup, className: string)}
  <a
    href={detectionHref(g.latestDetectionId)}
    data-detection={g.latestDetectionId}
    title={who(g)?.value ?? g.service}
    class="rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring {className}"
    onclick={(e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      show(g);
    }}
  >
    {#if who(g)}
      <span class="text-xs text-muted-foreground">{ENTITY_LABEL[who(g)!.type]}</span>
      <span class="font-mono text-xs">{entityText(who(g)!.value)}</span>
    {:else}
      Nobody named in the log
    {/if}
  </a>
{/snippet}

{#snippet whoCell(g: DetectionGroup)}{@render rowLink(g, 'block truncate')}{/snippet}
{#snippet serviceCell(g: DetectionGroup)}
  <span class="block max-w-[12rem] truncate font-mono text-xs" title={g.service}>{g.service}</span>
{/snippet}
{#snippet countCell(g: DetectionGroup)}{g.count.toLocaleString('en-US')}{/snippet}
{#snippet lastCell(g: DetectionGroup)}<Timestamp value={g.to} precision="second" />{/snippet}
{#snippet incidentCell(g: DetectionGroup)}
  {#if g.incidentId}
    <a class="text-primary-text hover:underline" href="/dashboard/incidents/{g.incidentId}">Open incident</a>
  {:else}
    <span class="text-muted-foreground">None</span>
  {/if}
{/snippet}

{#snippet mobileRow(g: DetectionGroup)}
  {@render rowLink(g, 'block break-all text-sm')}
  <span class="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
    <span>{count(g.count, 'detection')}</span>
    <span class="break-all font-mono">{g.service}</span>
    <Timestamp value={g.to} relative />
    {#if g.incidentId}<span>In an incident</span>{/if}
  </span>
{/snippet}

{#snippet sampleActions(d: DetectionEvent)}
  <!-- A sample is made from the stored log, which belongs to a project. -->
  {#if d.logId && d.projectId}
    <div class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      Keep it as a sample the rule
      <Button variant="outline" size="sm" class="h-7 px-2 text-xs max-md:h-11" onclick={() => onSample?.(d, true)}>must match</Button>
      <Button variant="outline" size="sm" class="h-7 px-2 text-xs max-md:h-11" onclick={() => onSample?.(d, false)}>must not match</Button>
    </div>
  {/if}
{/snippet}

<ListPanel
  label="Detections of this rule"
  count={error ? null : total}
  noun={['row', 'rows']}
  note={test ? 'last 7 days, made in test: no incident, no notice, counted nowhere' : 'last 7 days, identical ones share a row'}
  loading={loading && rows.length === 0}
>
  {#snippet controls()}
    <label class="flex items-center gap-2 text-sm max-md:min-h-11">
      <Checkbox checked={test} onCheckedChange={(v) => (chosen = v === true)} />
      Made in test
    </label>
    <Button variant="outline" size="sm" class="max-md:h-11" href={detectionsHref({ ruleId, test })}>Open in Detections</Button>
  {/snippet}
  {#if error}
    <EmptyState variant="error" title="Could not load the detections" description={error}>
      {#snippet actions()}<Button variant="outline" size="sm" onclick={() => load()}>Retry</Button>{/snippet}
    </EmptyState>
  {:else}
    <DataTable
      {columns}
      {rows}
      rowKey={groupKey}
      loading={loading && rows.length === 0}
      mobileRow={snip(mobileRow)}
      mobileSkeletonClass="h-16"
      rowActive={(g: DetectionGroup) => openRow !== null && groupKey(g) === groupKey(openRow)}
      onRowClick={show}
    >
      {#snippet empty()}{test ? 'Nothing found in test in the last 7 days' : 'No detections in the last 7 days'}{/snippet}
    </DataTable>
  {/if}
  {#snippet footer()}
    {#if !error}
      <Pagination
        page={pageNumber}
        pageSize={SIZE}
        {total}
        onPageChange={(p) => {
          pageNumber = p;
          void load();
        }}
      />
    {/if}
  {/snippet}
</ListPanel>

<DetectionPanel
  open={openRow !== null}
  group={openRow}
  {organizationId}
  projectName={openRow ? projectName(openRow.projectId) : ''}
  {test}
  {canManage}
  index={index >= 0 ? index : null}
  size={rows.length}
  {period}
  onStep={step}
  onClose={() => (openRow = null)}
  onRetry={() => load()}
  onAction={(a, g) => {
    target = g;
    action = a;
  }}
  onMarked={(exceptions) => {
    toastStore.success(
      exceptions === 0 ? 'Incident marked as false positive' : `Incident marked as false positive, ${count(exceptions, 'exception')} added`,
    );
    changed();
  }}
  {focusRow}
  onOpenPage={() => index >= 0 && rememberTrail({ organizationId, rows, test, back: detectionsHref({ ruleId, test }) })}
  logActions={onSample ? (sampleActions as unknown as Snippet<[DetectionEvent]>) : undefined}
/>
<SelectionActions bind:action {organizationId} selection={{ detectionGroups: target ? [groupRef(target)] : [] }} onDone={done} />
