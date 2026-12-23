<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { untrack, type Snippet } from 'svelte';
  import { browser } from '$app/environment';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { detectorsAPI, type DetectorListItem, type DetectorState, type DetectorType, type TravelSummary, type VolumeSummary } from '$lib/api/detectors';
  import { projectsAPI } from '$lib/api/projects';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import { SelectField } from '$lib/components/ui/select';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import ListFilters from '$lib/components/app/ListFilters.svelte';
  import ListSearch from '$lib/components/app/ListSearch.svelte';
  import FilterChips from '$lib/components/app/FilterChips.svelte';
  import type { FilterChip } from '$lib/components/app/filter-chips';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import StateBadge from '$lib/components/detectors/StateBadge.svelte';
  import { KIND_LABELS, MAX_DETECTORS, STATE_TEXT } from '$lib/components/detectors/detector-text';
  import Plus from '@lucide/svelte/icons/plus';
  import Notice from '$lib/components/app/Notice.svelte';

  let detectors = $state<DetectorListItem[]>([]);
  let projects = $state<Record<string, string>>({});
  let loading = $state(true);
  let error = $state('');

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const canManage = $derived($currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin');

  const travel = (d: DetectorListItem) => d.summary as unknown as TravelSummary | null;
  const volume = (d: DetectorListItem) => d.summary as unknown as VolumeSummary | null;

  const waiting = $derived(
    detectors.filter((d) => d.type === 'impossible_travel' && (travel(d)?.proposedAddresses ?? 0) > 0),
  );

  const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

  const hrefOf = (d: DetectorListItem) => `/dashboard/security/detectors/${d.id}`;

  function watches(d: DetectorListItem): string {
    if (d.type === 'log_volume') {
      const s = volume(d);
      return s ? `How much ${count(s.services, 'service')} ${s.services === 1 ? 'writes' : 'write'}` : 'How much services write';
    }
    return `Sign-ins in ${d.projectId ? (projects[d.projectId] ?? 'one project') : 'all projects'}`;
  }

  /** What stands out now, most important first. */
  function now(d: DetectorListItem): string[] {
    if (d.type === 'log_volume') {
      const s = volume(d);
      return [
        s?.anomalous ? `${s.anomalous.toLocaleString('en-US')} out of line now` : '',
        s?.held ? 'Alerts held back' : '',
        s?.learning ? `${s.learning.toLocaleString('en-US')} still learning` : '',
      ].filter(Boolean);
    }
    const places = travel(d)?.proposedPlaces ?? 0;
    return places > 0 ? [`${count(places, 'pair of places', 'pairs of places')} to look at`] : [];
  }

  const full = $derived(detectors.length >= MAX_DETECTORS);

  // An organization has few of them at most: they are filtered here.
  let text = $state('');
  let kind = $state<DetectorType | ''>('');
  let inState = $state<DetectorState | ''>('');
  const shown = $derived(
    detectors.filter(
      (d) =>
        (!kind || d.type === kind) && (!inState || d.state === inState) && d.name.toLowerCase().includes(text.trim().toLowerCase()),
    ),
  );
  const chips = $derived<FilterChip[]>([
    ...(text.trim() ? [{ label: `Search: ${text.trim()}`, onRemove: () => (text = '') }] : []),
    ...(kind ? [{ label: `Kind: ${KIND_LABELS[kind]}`, onRemove: () => (kind = '') }] : []),
    ...(inState ? [{ label: `State: ${STATE_TEXT[inState].label}`, onRemove: () => (inState = '') }] : []),
  ]);
  function clearFilters() {
    text = '';
    kind = '';
    inState = '';
  }

  // svelte-check sees two copies of the Snippet type.
  const snip = (s: unknown) => s as Snippet<[DetectorListItem]>;
  const columns = $derived<DataTableColumn<DetectorListItem>[]>([
    { key: 'name', header: 'Name', class: 'w-full max-w-0 min-w-52', cell: snip(nameCell) },
    { key: 'state', header: 'State', class: 'whitespace-nowrap', cell: snip(stateCell) },
    { key: 'found', header: 'Found lately', class: 'whitespace-nowrap', cell: snip(foundCell) },
  ]);

  let sequence = 0;
  async function load() {
    const org = $currentOrganization;
    if (!org) return;
    const current = ++sequence;
    loading = true;
    error = '';
    try {
      const list = await detectorsAPI.list(org.id);
      if (current !== sequence) return;
      detectors = list;
    } catch (e) {
      if (current !== sequence) return;
      error = e instanceof Error ? e.message : 'Failed to load detectors';
    } finally {
      if (current === sequence) loading = false;
    }
    projectsAPI
      .getProjects(org.id)
      .then((res) => (projects = Object.fromEntries(res.projects.map((p) => [p.id, p.name]))))
      .catch(() => (projects = {}));
  }

  let listedOrg = '';
  $effect(() => {
    const org = $currentOrganization?.id;
    if (!browser || !org) return;
    untrack(() => {
      if (listedOrg !== org) detectors = [];
      listedOrg = org;
      load();
    });
  });
</script>

<svelte:head>
  <title>Detectors - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <SecurityHeader
    section="detectors"
    description="What no single log shows, such as an impossible trip between two sign-ins or a service that goes quiet."
  >
    {#snippet primary()}
      {#if canManage}
        {#if !loading && !error}
          <span id="detector-count" class="text-sm tabular-nums text-muted-foreground">
            {detectors.length} of {MAX_DETECTORS} detectors{full ? ': delete one to create another' : ''}
          </span>
        {/if}
        {#if full}
          <Button size="sm" class="max-md:h-11 max-md:flex-1" disabled aria-describedby="detector-count">
            <Plus aria-hidden="true" />
            New detector
          </Button>
        {:else}
          <Button {@attach shortcutKey(PAGE_KEYS.create, 'New detector')} size="sm" class="max-md:h-11 max-md:flex-1" href="/dashboard/security/detectors/new">
            <Plus aria-hidden="true" />
            New detector
          </Button>
        {/if}
      {/if}
    {/snippet}
  </SecurityHeader>

  <div class="space-y-4">
    {#if loading || detectors.length > 0}
      <div class="space-y-2">
        <ListFilters>
          <ListSearch label="Search detectors" placeholder="Search detectors by name" bind:value={text} />
          <SelectField
            aria-label="Kind"
            class="h-9 w-auto max-md:h-11 max-md:flex-1"
            value={kind}
            onValueChange={(v) => (kind = v as DetectorType | '')}
            options={[{ value: '', label: 'All kinds' }, ...Object.entries(KIND_LABELS).map(([value, label]) => ({ value, label }))]}
          />
          <SelectField
            aria-label="State"
            class="h-9 w-auto max-md:h-11 max-md:flex-1"
            value={inState}
            onValueChange={(v) => (inState = v as DetectorState | '')}
            options={[{ value: '', label: 'All states' }, ...Object.entries(STATE_TEXT).map(([value, t]) => ({ value, label: t.label }))]}
          />
        </ListFilters>
        <FilterChips {chips} onClear={clearFilters} />
      </div>
    {/if}

    {#if !error}
      {#each waiting as d (d.id)}
        {@const n = travel(d)!.proposedAddresses}
        <Notice
          tone="warning"
          title="{count(n, 'address', 'addresses')} of &quot;{d.name}&quot; {n === 1 ? 'waits' : 'wait'} for a decision"
          text="{n === 1 ? 'Is it' : 'Are they'} an office, a VPN or an attack? Your answer tells the detector how to treat {n === 1 ? 'it' : 'them'}."
        >
          {#snippet actions()}
            <Button size="sm" variant="outline" class="max-md:h-11" aria-label="{canManage ? 'Decide' : 'See'}: {d.name}" href="{hrefOf(d)}#decisions">{canManage ? 'Decide' : 'See'}</Button>
          {/snippet}
        </Notice>
      {/each}
    {/if}

    <ListPanel
      label="Detectors"
      count={error ? null : shown.length}
      noun={['detector', 'detectors']}
      note={canManage ? undefined : 'Only owners and admins can change detectors'}
      {loading}
    >
      {#if error}
        <EmptyState variant="error" title="Could not load detectors" description={error}>
          {#snippet actions()}
            <Button variant="outline" size="sm" onclick={load}>Retry</Button>
          {/snippet}
        </EmptyState>
      {:else if !loading && detectors.length === 0}
        <EmptyState
          variant="setup"
          title="No detectors yet"
          description={canManage
            ? 'Nothing is switched on until you create one. Impossible travel watches sign-ins; log volume watches services that suddenly write much more, or nothing.'
            : 'Nothing is switched on. An owner or admin of the organization can create one.'}
        >
          {#snippet actions()}
            {#if canManage}<Button size="sm" href="/dashboard/security/detectors/new">Create a detector</Button>{/if}
          {/snippet}
        </EmptyState>
      {:else if !loading && shown.length === 0}
        <EmptyState variant="no-results" title="No detector matches these filters" description="Try a different search or remove a filter">
          {#snippet actions()}<Button size="sm" variant="outline" onclick={clearFilters}>Clear filters</Button>{/snippet}
        </EmptyState>
      {:else}
        <DataTable
          {columns}
          rows={shown}
          rowKey={(d: DetectorListItem) => d.id}
          loading={loading && detectors.length === 0}
          mobileRow={snip(mobileRow)}
          mobileSkeletonClass="h-28"
          rowHref={hrefOf}
        />
      {/if}
    </ListPanel>
  </div>
</div>

{#snippet nameCell(d: DetectorListItem)}
  <a
    class="block truncate rounded-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-md:whitespace-normal max-md:break-words"
    title={d.name}
    href={hrefOf(d)}>{d.name}</a>
  <p class="truncate text-xs text-muted-foreground max-md:whitespace-normal">{KIND_LABELS[d.type]} · {watches(d)}</p>
{/snippet}
{#snippet stateCell(d: DetectorListItem)}
  <span class="flex flex-wrap items-center gap-x-2 gap-y-0.5">
    <StateBadge state={d.state} />
    <span class="text-xs text-muted-foreground max-xl:hidden">{STATE_TEXT[d.state].short}</span>
  </span>
{/snippet}
{#snippet foundCell(d: DetectorListItem)}
  {@const extra = now(d)}
  <p>
    {#if d.lastFiredAt}Fired <Timestamp value={d.lastFiredAt} relative />{:else}<span class="text-muted-foreground">Nothing yet</span>{/if}
  </p>
  {#if extra.length > 0}<p class="text-xs text-muted-foreground">{extra.join(', ')}</p>{/if}
{/snippet}
{#snippet mobileRow(d: DetectorListItem)}
  <div class="space-y-1.5 text-sm">
    {@render nameCell(d)}
    <p class="flex flex-wrap items-center gap-2"><StateBadge state={d.state} /><span class="text-xs text-muted-foreground">{STATE_TEXT[d.state].short}</span></p>
    <div class="text-xs">{@render foundCell(d)}</div>
  </div>
{/snippet}
