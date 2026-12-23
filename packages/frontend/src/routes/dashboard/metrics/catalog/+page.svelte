<script lang="ts">
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import type { Snippet } from 'svelte';
  import ListFilters from '$lib/components/app/ListFilters.svelte';
  import ListSearch from '$lib/components/app/ListSearch.svelte';
  import RefreshControl from '$lib/components/app/RefreshControl.svelte';
  import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
  import { untrack } from 'svelte';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import type { MetricCatalogEntry } from '@logtide/shared';
  import { currentOrganization } from '$lib/stores/organization';
  import { scopeStore } from '$lib/stores/scope';
  import { layoutStore } from '$lib/stores/layout';
  import { projectsAPI } from '$lib/api/projects';
  import { metricsV2API } from '$lib/api/metrics-v2';
  import { catalogPrefixOf, exploreHrefForMetric, scopeParamsOf, scopeProjectIds } from '$lib/utils/metrics-explore';

  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ScopeBar from '$lib/components/app/ScopeBar.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Badge } from '$lib/components/ui/badge';
  import MetricDetailPanel from '$lib/components/metrics/catalog/MetricDetailPanel.svelte';
  import CatalogSourceList from '$lib/components/metrics/catalog/CatalogSourceList.svelte';
  import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
  import { parseCatalogSource, sourceHref } from '$lib/components/metrics/sources/source-model';

  const maxWidthClass = layoutStore.maxWidthClass;
  const containerPadding = layoutStore.containerPadding;

  type SortKey = 'name' | 'type' | 'unit' | 'projects' | 'lastSeen';

  // Snippets declared in the template are typed loosely by svelte-check.
  const snip = (s: unknown) => s as Snippet<[MetricCatalogEntry]>;

  const COLUMNS: DataTableColumn<MetricCatalogEntry>[] = [
    { key: 'name', header: 'Name', sortable: true, main: true, cell: snip(nameCell) },
    { key: 'type', header: 'Type', sortable: true, priority: 1, fold: 'plain', cell: snip(typeCell) },
    { key: 'unit', header: 'Unit', sortable: true, priority: 3, cell: snip(unitCell) },
    { key: 'projects', header: 'Projects', sortable: true, priority: 4, class: 'text-right tabular-nums', cell: snip(projectsCell) },
    { key: 'lastSeen', header: 'Last seen', sortable: true, priority: 2, cell: snip(lastSeenCell) },
    { key: 'description', header: 'Description', priority: 5, fold: (e) => e.description, cell: snip(descriptionCell) },
  ];

  const initial = untrack(() => page.url.searchParams);
  let searchInput = $state(initial.get('search') ?? '');
  let search = $state(initial.get('search') ?? '');
  let prefix = $state(initial.get('prefix') ?? '');
  /** `host:<name>` or `service:<name>` (from a host or service page): only what that source sent. */
  let source = $state(parseCatalogSource(initial.get('source')));
  let selectedName = $state<string | null>(initial.get('metric'));
  let sortKey = $state<SortKey>('name');
  let sortDir = $state<'asc' | 'desc'>('asc');

  let projects = $state<{ id: string; name: string }[]>([]);
  let projectsOrg: string | null = null;
  $effect(() => {
    const orgId = $currentOrganization?.id;
    if (!orgId || orgId === projectsOrg) return;
    projectsOrg = orgId;
    projectsAPI
      .getProjects(orgId)
      .then((res) => {
        if (orgId === $currentOrganization?.id) projects = res.projects.map((p) => ({ id: p.id, name: p.name }));
      })
      .catch(() => {
        projects = [];
      });
  });

  // Debounce the search box.
  $effect(() => {
    const value = searchInput.trim();
    if (value === search) return;
    const timer = setTimeout(() => (search = value), 250);
    return () => clearTimeout(timer);
  });

  // ---- load ----
  const scopeIds = $derived(scopeProjectIds($scopeStore.projectIds));
  let entries = $state<MetricCatalogEntry[]>([]);
  let loading = $state(false);
  let error = $state<string | null>(null);

  let seq = 0;
  /** Loads the catalog for the current filters. A tick (`quiet`) keeps what is on screen if it fails. */
  function load(quiet: boolean): Promise<void> {
    const orgId = $currentOrganization?.id;
    if (!orgId) return Promise.resolve();
    const mine = ++seq;
    if (!quiet) {
      loading = true;
      error = null;
    }
    return metricsV2API
      .getCatalog({ organizationId: orgId, projectIds: scopeIds, search: search || undefined, source: source ? `${source.kind}:${source.name}` : undefined })
      .then((r) => {
        if (mine !== seq) return;
        entries = r.metrics;
        error = null;
      })
      .catch((e) => {
        if (mine !== seq || quiet) return;
        entries = [];
        error = e instanceof Error ? e.message : 'Could not load the metric catalog';
      })
      .finally(() => {
        if (mine === seq) loading = false;
      });
  }

  $effect(() => {
    void $currentOrganization?.id;
    void scopeIds;
    void search;
    void source;
    untrack(() => void load(false));
    return () => {
      seq++;
    };
  });

  // Off unless the user picks an interval.
  const autoRefresh = createAutoRefresh({
    key: 'metrics-catalog',
    onRefresh: (reason) => load(reason === 'auto'),
    disabled: () => !$currentOrganization?.id,
  });

  // ---- derived view ----
  const prefixes = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const e of entries) {
      const p = catalogPrefixOf(e.name);
      counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 12);
  });

  const rows = $derived.by(() => {
    const list = prefix ? entries.filter((e) => catalogPrefixOf(e.name) === prefix) : [...entries];
    const dir = sortDir === 'asc' ? 1 : -1;
    const value = (e: MetricCatalogEntry): string | number => {
      switch (sortKey) {
        case 'type':
          return e.type;
        case 'unit':
          return e.unit ?? '';
        case 'projects':
          return e.projectIds.length;
        case 'lastSeen':
          return Date.parse(e.lastSeen) || 0;
        default:
          return e.name;
      }
    };
    return list.sort((a, b) => {
      const x = value(a);
      const y = value(b);
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
      return c * dir || a.name.localeCompare(b.name);
    });
  });

  const selected = $derived(selectedName ? (entries.find((e) => e.name === selectedName) ?? null) : null);

  /** A column of numbers or times is first wanted with the largest on top. */
  function setSort(next: { key: string; dir: 'asc' | 'desc' } | undefined) {
    if (!next) return;
    const key = next.key as SortKey;
    const descFirst = key === 'lastSeen' || key === 'projects';
    sortDir = key === sortKey ? next.dir : descFirst ? 'desc' : 'asc';
    sortKey = key;
  }

  // ---- URL state (search, prefix and the open metric) ----
  $effect(() => {
    const next = { search, prefix, metric: selectedName, source: source ? `${source.kind}:${source.name}` : null };
    untrack(() => {
      const url = new URL(page.url);
      for (const [k, v] of Object.entries(next)) {
        if (v) url.searchParams.set(k, v);
        else url.searchParams.delete(k);
      }
      if (url.search !== page.url.search) goto(url, { replaceState: true, keepFocus: true, noScroll: true });
    });
  });

  const scopeSearch = $derived(scopeParamsOf(page.url.searchParams));
  const exploreHref = $derived(
    selected ? exploreHrefForMetric(selected, scopeSearch) : '/dashboard/metrics/explore',
  );
</script>

<svelte:head>
  <title>Metric catalog - LogTide</title>
</svelte:head>

{#snippet nameCell(e: MetricCatalogEntry)}
  <button
    type="button"
    data-testid="catalog-name"
    class="break-all rounded-sm text-left font-mono text-xs hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    onclick={() => (selectedName = e.name)}
  >
    {e.name}
  </button>
{/snippet}
{#snippet typeCell(e: MetricCatalogEntry)}<Badge variant="outline">{e.type}</Badge>{/snippet}
{#snippet unitCell(e: MetricCatalogEntry)}<span class="text-muted-foreground">{e.unit || '-'}</span>{/snippet}
{#snippet projectsCell(e: MetricCatalogEntry)}{e.projectIds.length.toLocaleString('en-US')}{/snippet}
{#snippet lastSeenCell(e: MetricCatalogEntry)}<span class="text-muted-foreground"><Timestamp value={e.lastSeen} relative /></span>{/snippet}
{#snippet descriptionCell(e: MetricCatalogEntry)}<span class="text-muted-foreground">{e.description ?? ''}</span>{/snippet}

<div class="container mx-auto {$containerPadding} {$maxWidthClass}">
  <PageHeader title="Metric catalog" description="Every metric your sources send, with its type, unit and attributes">
    {#snippet actions()}
      <RefreshControl refresh={autoRefresh} busy={loading} />
    {/snippet}
  </PageHeader>


  <div class="mb-4">
    <ScopeBar mode="multi" {projects} showTime={false} hideZoneOnMobile />
  </div>

  <div class="grid gap-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
  <aside class="lg:sticky lg:top-4 lg:self-start">
    {#if $currentOrganization}
      <CatalogSourceList
        organizationId={$currentOrganization.id}
        projectIds={scopeIds}
        selected={source}
        onSelect={(next) => (source = next)}
      />
    {/if}
  </aside>

  <section class="min-w-0">
  <div class="mb-3">
  <ListFilters>
    <ListSearch label="Search metrics" placeholder="Search metrics" bind:value={searchInput} />
    <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by prefix">
      <button
        type="button"
        class="rounded-full border px-2.5 py-1 text-xs {prefix === '' ? 'border-primary bg-primary text-primary-foreground' : 'border-border text-muted-foreground hover:bg-muted'}"
        aria-pressed={prefix === ''}
        onclick={() => (prefix = '')}
      >
        All
      </button>
      {#each prefixes as [p, count] (p)}
        <button
          type="button"
          class="rounded-full border px-2.5 py-1 text-xs {prefix === p ? 'border-primary bg-primary text-primary-foreground' : 'border-border text-muted-foreground hover:bg-muted'}"
          aria-pressed={prefix === p}
          onclick={() => (prefix = prefix === p ? '' : p)}
        >
          {p === 'other' ? 'other' : `${p}.`}
          <span class="ml-1 opacity-70">{count.toLocaleString('en-US')}</span>
        </button>
      {/each}
    </div>
  </ListFilters>
  </div>

  {#if source}
    <p class="-mt-1 mb-3 flex items-center gap-1.5 text-sm text-muted-foreground" data-testid="catalog-source">
      Metrics sent by the {source.kind}
      <a class="inline-flex items-center gap-0.5 font-medium text-foreground hover:underline" href={sourceHref(source.kind, source.name)}>
        {source.name}<ArrowUpRight class="h-3.5 w-3.5" aria-hidden="true" />
      </a>
    </p>
  {/if}
  {#if error}
    <EmptyState variant="error" title="Could not load the catalog" description={error} />
  {:else if loading && entries.length === 0}
    <div class="py-16 text-center text-sm text-muted-foreground" role="status">Loading metrics</div>
  {:else if rows.length === 0}
    <EmptyState
      variant={search || prefix || source ? 'no-results' : 'no-data'}
      title={search || prefix || source ? 'No metrics match' : 'No metrics yet'}
      description={search || prefix || source
        ? 'Try another search or clear the filters.'
        : 'Metrics show up here as soon as a source sends them.'}
    />
  {:else}
    <ListPanel label="Metrics" count={rows.length} noun={['metric', 'metrics']}>
      <DataTable
        label="Metrics"
        columns={COLUMNS}
        {rows}
        rowKey={(e: MetricCatalogEntry) => e.name}
        bind:sort={() => ({ key: sortKey, dir: sortDir }), setSort}
        onRowClick={(e: MetricCatalogEntry) => (selectedName = e.name)}
        rowActive={(e: MetricCatalogEntry) => e.name === selectedName}
      />
    </ListPanel>
  {/if}
  </section>
  </div>

  {#if $currentOrganization}
    <MetricDetailPanel
      entry={selected}
      organizationId={$currentOrganization.id}
      projectIds={scopeIds}
      {exploreHref}
      onClose={() => (selectedName = null)}
    />
  {/if}
</div>
