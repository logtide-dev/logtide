<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { riskAPI, type EntitySummary, type EntityType, type RiskSettings } from '$lib/api/risk';
  import { projectsAPI } from '$lib/api/projects';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import DebouncedSearch from '$lib/components/siem/shared/DebouncedSearch.svelte';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import ListFilters from '$lib/components/app/ListFilters.svelte';
  import MoreFilters from '$lib/components/app/MoreFilters.svelte';
  import FilterChips from '$lib/components/app/FilterChips.svelte';
  import FilterChoices from '$lib/components/app/FilterChoices.svelte';
  import type { FilterChip } from '$lib/components/app/filter-chips';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import Settings from '@lucide/svelte/icons/settings';
  import { Button } from '$lib/components/ui/button';
  import { SelectField } from '$lib/components/ui/select';
  import ScoreBar from '$lib/components/entities/ScoreBar.svelte';
  import TypeIcon from '$lib/components/entities/TypeIcon.svelte';
  import { TYPE_LABELS, changeText, entityHref, n, pointsText, tacticName } from '$lib/components/entities/entity-text';
  import ArrowUp from '@lucide/svelte/icons/arrow-up';
  import ArrowDown from '@lucide/svelte/icons/arrow-down';
  import Minus from '@lucide/svelte/icons/minus';

  const PAGE_SIZE = 50;

  let settings = $state<RiskSettings | null>(null);
  let entities = $state<EntitySummary[]>([]);
  let total = $state(0);
  let truncated = $state(false);
  let readFrom = $state<string | null>(null);
  let projects = $state<Array<{ id: string; name: string }>>([]);
  let loading = $state(true);
  let error = $state('');

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const type = $derived.by(() => {
    const raw = page.url.searchParams.get('type');
    return raw === 'ip' || raw === 'host' || raw === 'user' ? (raw as EntityType) : '';
  });
  const projectId = $derived(page.url.searchParams.get('project') ?? '');
  const search = $derived(page.url.searchParams.get('q') ?? '');
  const excludedToo = $derived(page.url.searchParams.get('excluded') === 'true');
  const pageNumber = $derived(Math.max(1, Number(page.url.searchParams.get('page')) || 1));
  const filtered = $derived(!!(type || projectId || search));
  const off = $derived(!!settings && !settings.entitiesEnabled && !settings.usersEnabled);

  function setParams(patch: Record<string, string>) {
    const params = new URLSearchParams(page.url.searchParams);
    for (const [key, value] of Object.entries(patch)) {
      if (value) params.set(key, value);
      else params.delete(key);
    }
    const qs = params.toString();
    goto(qs ? `?${qs}` : page.url.pathname, { replaceState: true, keepFocus: true, noScroll: true });
  }

  let sequence = 0;
  async function load() {
    const org = $currentOrganization;
    if (!org) return;
    const current = ++sequence;
    loading = true;
    error = '';
    try {
      const nextSettings = await riskAPI.settings(org.id);
      const result = await riskAPI.entities({
        organizationId: org.id,
        type: type || undefined,
        projectId: projectId || undefined,
        search: search || undefined,
        includeExcluded: excludedToo,
        limit: PAGE_SIZE,
        offset: (pageNumber - 1) * PAGE_SIZE,
      });
      if (current !== sequence) return;
      settings = nextSettings;
      entities = result.entities;
      total = result.total;
      truncated = result.truncated;
      readFrom = result.readFrom ?? null;
    } catch (e) {
      if (current !== sequence) return;
      error = e instanceof Error ? e.message : 'Failed to load entities';
    } finally {
      if (current === sequence) loading = false;
    }
  }

  let listedOrg = '';
  $effect(() => {
    if (!browser || !$currentOrganization) return;
    page.url.search;
    const org = $currentOrganization.id;
    untrack(() => {
      // The rows stay until the new ones arrive, but never those of another organization.
      if (listedOrg !== org) {
        listedOrg = org;
        settings = null;
        entities = [];
        total = 0;
      }
      load();
    });
  });

  $effect(() => {
    const org = $currentOrganization;
    if (!browser || !org) return;
    projectsAPI
      .getProjects(org.id)
      .then((res) => (projects = res.projects.map((p) => ({ id: p.id, name: p.name }))))
      .catch(() => (projects = []));
  });

  const projectName = (id: string | null) => (id ? (projects.find((p) => p.id === id)?.name ?? 'Unknown project') : 'No project');
  const typeOptions = $derived([
    { value: '', label: 'All types' },
    { value: 'ip', label: 'IP addresses' },
    { value: 'host', label: 'Hosts' },
    ...(settings?.usersEnabled && settings.canSeeUsers ? [{ value: 'user', label: 'Users' }] : []),
  ]);

  const chips = $derived<FilterChip[]>([
    ...(search ? [{ label: `Search: ${search}`, onRemove: () => setParams({ q: '', page: '' }) }] : []),
    ...(type ? [{ label: `Type: ${TYPE_LABELS[type]}`, onRemove: () => setParams({ type: '', page: '' }) }] : []),
    ...(projectId ? [{ label: `Project: ${projectName(projectId)}`, onRemove: () => setParams({ project: '', page: '' }) }] : []),
    ...(excludedToo ? [{ label: 'With excluded ones', onRemove: () => setParams({ excluded: '', page: '' }) }] : []),
  ]);
  const clearFilters = () => setParams({ q: '', type: '', project: '', excluded: '', page: '' });

  const count = (value: number) => `${n(value)} ${value === 1 ? 'detection' : 'detections'}`;

  /** The bars are compared with each other: the highest of the page is a full one. */
  const highest = $derived(Math.max(0, ...entities.map((e) => e.score)));

  // svelte-check sees two copies of the Snippet type.
  const asSnippet = (s: unknown) => s as Snippet;
  const snip = (s: unknown) => s as Snippet<[EntitySummary]>;
  const columns = $derived<DataTableColumn<EntitySummary>[]>([
    { key: 'entity', header: 'Entity', class: 'w-full max-w-0 min-w-52', cell: snip(entityCell) },
    { key: 'score', header: 'Score', class: 'min-w-52', cell: snip(scoreCell) },
    { key: 'change', header: 'Last 24 hours', class: 'whitespace-nowrap max-xl:hidden', cell: snip(changeCell) },
    { key: 'activity', header: 'What was seen', class: 'min-w-48 max-xl:hidden', cell: snip(activityCell) },
    { key: 'incident', header: 'Incident', class: 'whitespace-nowrap', cell: snip(incidentCell) },
  ]);
</script>

<svelte:head>
  <title>Entities - LogTide</title>
</svelte:head>

{#snippet entityCell(e: EntitySummary)}
  <div class="flex items-center gap-2.5">
    <TypeIcon type={e.type} />
    <div class="min-w-0 flex-1">
      <a
        class="block truncate rounded-sm font-mono font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        title={e.value}
        href={entityHref(e)}
      >{e.value}</a>
      <p class="truncate text-xs text-muted-foreground">
        {TYPE_LABELS[e.type]} · {projectName(e.projectId)}{#if e.excluded}{' '}· Excluded{/if}
      </p>
    </div>
  </div>
{/snippet}
{#snippet scoreCell(e: EntitySummary)}
  <p class="whitespace-nowrap">
    <span class="font-semibold tabular-nums">{pointsText(e.score)}</span><span class="text-muted-foreground">, incident at {n(e.threshold)}</span>
  </p>
  <ScoreBar score={e.score} threshold={e.threshold} max={highest} class="mt-1" />
{/snippet}
{#snippet changeCell(e: EntitySummary)}
  <span class="inline-flex items-center gap-1 text-muted-foreground">
    {#if e.score > e.previousScore}
      <ArrowUp class="size-3.5" aria-hidden="true" />
    {:else if e.score < e.previousScore}
      <ArrowDown class="size-3.5" aria-hidden="true" />
    {:else}
      <Minus class="size-3.5" aria-hidden="true" />
    {/if}
    {changeText(e.score, e.previousScore, false)}
  </span>
{/snippet}
{#snippet activityCell(e: EntitySummary)}
  {@const [first, ...others] = e.tactics.map(tacticName)}
  <p class="whitespace-nowrap" title={others.length > 0 ? [first, ...others].join(', ') : undefined}>
    {first ?? 'No attack stage named'}{#if others.length > 0}{' '}<span class="text-muted-foreground" aria-hidden="true">+{others.length}</span><span class="sr-only">, {others.join(', ')}</span>{/if}
  </p>
  <p class="whitespace-nowrap text-xs text-muted-foreground">{count(e.detections)}, last <Timestamp value={e.lastDetectionAt} relative /></p>
{/snippet}
{#snippet incidentCell(e: EntitySummary)}
  {#if e.incidentId}
    <a class="text-primary-text hover:underline" href="/dashboard/incidents/{e.incidentId}">Open incident</a>
  {:else}
    <span class="text-muted-foreground">None</span>
  {/if}
{/snippet}
{#snippet mobileRow(e: EntitySummary)}
  <div class="space-y-2 text-sm">
    {@render entityCell(e)}
    {@render scoreCell(e)}
    <p class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <span>{@render changeCell(e)} <span class="text-muted-foreground">in 24 hours</span></span>
      <span class="text-muted-foreground">{count(e.detections)}, last <Timestamp value={e.lastDetectionAt} relative /></span>
    </p>
    {#if e.incidentId}<p class="text-sm">{@render incidentCell(e)}</p>{/if}
  </div>
{/snippet}

{#snippet tooMany()}
  <p class="text-sm">
    There are too many detections to read them all. These scores come from the newest 100,000{#if readFrom}{' '}(since <Timestamp value={readFrom} precision="minute" />){/if}. Older ones are left out: entities seen only before then are not listed, and the scores of the others are not exact.
  </p>
{/snippet}

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <SecurityHeader
    section="entities"
    description="Addresses and hosts with the signals gathered about them lately. A score is a sum of detections, not a verdict."
    more={[{ label: 'Score settings', icon: Settings, href: '/dashboard/security/entities/settings' }]}
  />

  <div class="space-y-4">
    {#if !off}
      <div class="space-y-2">
        <ListFilters>
          <DebouncedSearch
            label="Search by address, host or user"
            placeholder="Search an address or a host"
            value={search}
            onChange={(q) => setParams({ q, page: '' })}
          />
          <MoreFilters mainCount={type ? 1 : 0} count={(projectId ? 1 : 0) + (excludedToo ? 1 : 0)}>
            {#snippet main()}
              <SelectField
                aria-label="Type"
                class="h-9 w-auto max-md:h-11 max-md:w-full"
                value={type}
                onValueChange={(v) => setParams({ type: v, page: '' })}
                options={typeOptions}
              />
            {/snippet}
            <div>
              <p class="mb-1 text-xs font-medium text-muted-foreground" aria-hidden="true">Project</p>
              <SelectField
                aria-label="Project"
                class="w-full max-md:h-11"
                value={projectId}
                onValueChange={(v) => setParams({ project: v, page: '' })}
                options={[{ value: '', label: 'All projects' }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
              />
            </div>
            <FilterChoices
              label="Left out of the score"
              heading
              options={[{ value: 'excluded', label: 'Show excluded ones too' }]}
              selected={excludedToo ? ['excluded'] : []}
              onChange={(next) => setParams({ excluded: next.length > 0 ? 'true' : '', page: '' })}
            />
          </MoreFilters>
        </ListFilters>
        <FilterChips {chips} onClear={clearFilters} />
      </div>
    {/if}

    <ListPanel
      label="Entities"
      count={error || off ? null : total}
      noun={['entity', 'entities']}
      note={!error && !off && total > 0 ? 'highest score first' : undefined}
      {loading}
      notices={truncated && !off ? asSnippet(tooMany) : undefined}
    >
      {#if error}
        <EmptyState variant="error" title="Could not load entities" description={error}>
          {#snippet actions()}
            <Button variant="outline" size="sm" onclick={load}>Retry</Button>
          {/snippet}
        </EmptyState>
      {:else if off}
        <EmptyState
          variant="setup"
          title="The risk score is off"
          description="When on, LogTide adds up the detections of each public address and host, and opens an incident when many weak signals gather. It counts only what arrives after you turn it on."
        >
          {#snippet actions()}
            <Button size="sm" href="/dashboard/security/entities/settings">
              {settings?.canChangeEntities ? 'Turn it on' : 'See the settings'}
            </Button>
          {/snippet}
        </EmptyState>
      {:else if !loading && entities.length === 0}
        <EmptyState
          variant={filtered ? 'no-results' : 'no-data'}
          title={filtered ? 'Nothing matches these filters' : 'No entity has points'}
          description={filtered
            ? 'Try a different search or remove a filter'
            : 'An address or a host shows up here once a security detection names it. None has in the last 7 days.'}
        >
          {#snippet actions()}
            {#if filtered}<Button variant="outline" size="sm" onclick={clearFilters}>Clear filters</Button>{/if}
          {/snippet}
        </EmptyState>
      {:else}
        <DataTable
          {columns}
          rows={entities}
          rowKey={(e: EntitySummary) => `${e.projectId} ${e.type} ${e.value}`}
          loading={loading && entities.length === 0}
          mobileRow={snip(mobileRow)}
          mobileSkeletonClass="h-32"
          rowHref={entityHref}
        />
      {/if}
      {#snippet footer()}
        {#if !error && !off}
          <Pagination page={pageNumber} pageSize={PAGE_SIZE} {total} onPageChange={(p) => setParams({ page: p > 1 ? String(p) : '' })} />
        {/if}
      {/snippet}
    </ListPanel>
  </div>
</div>
