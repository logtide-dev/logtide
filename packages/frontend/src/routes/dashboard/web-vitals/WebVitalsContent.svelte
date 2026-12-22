<script lang="ts">
  import RefreshControl from '$lib/components/app/RefreshControl.svelte';
  import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
  import { untrack } from 'svelte';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import type { DataTableSort } from '$lib/components/app/data-table';
  import { authStore } from '$lib/stores/auth';
  import { layoutStore } from '$lib/stores/layout';
  import { currentOrganization } from '$lib/stores/organization';
  import { scopeStore, resolveRange } from '$lib/stores/scope';
  import { ProjectsAPI } from '$lib/api/projects';
  import { webVitalsAPI, type WebVitalsSummary } from '$lib/api/web-vitals';

  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ScopeBar from '$lib/components/app/ScopeBar.svelte';
  import VitalCard from '$lib/components/web-vitals/VitalCard.svelte';
  import RouteTable from '$lib/components/web-vitals/RouteTable.svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import { MAX_VITAL_SAMPLES } from '$lib/components/web-vitals/format';
  import { resolveScopeIds } from '$lib/utils/scope-ids';


  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-8 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  let token = $state<string | null>(null);
  $effect(() => authStore.subscribe((s) => (token = s.token)));
  let projectsAPI = $derived(new ProjectsAPI(() => token));

  let projects = $state<{ id: string; name: string }[]>([]);
  let projectsLoaded = $state(false);
  let projectsError = $state<string | null>(null);
  let projectsRequest = 0;

  $effect(() => {
    const org = $currentOrganization;
    const api = projectsAPI;
    if (!org) return;
    const request = ++projectsRequest;
    projectsLoaded = false;
    projectsError = null;
    (async () => {
      try {
        const res = await api.getProjects(org.id);
        if (request !== projectsRequest) return;
        projects = res.projects.map((p) => ({ id: p.id, name: p.name }));
      } catch (e) {
        if (request !== projectsRequest) return;
        projects = [];
        projectsError = e instanceof Error ? e.message : 'Could not load projects';
      } finally {
        if (request === projectsRequest) projectsLoaded = true;
      }
    })();
  });

  let summary = $state<WebVitalsSummary | null>(null);
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let bounds: { from: Date; to: Date } | null = null;
  let request = 0;

  // Empty selection = every project of the organization.
  let scopeIds = $derived(resolveScopeIds($scopeStore.projectIds, projects));
  let projectId = $derived(scopeIds.length > 0 ? scopeIds.join(',') : null);

  // The server reads each project on its own with an equal share of the sample cap.
  let projectCount = $derived(summary?.projectIds?.length ?? 1);
  let perProject = $derived(Math.floor(MAX_VITAL_SAMPLES / projectCount));

  let truncatedHint = $derived(`most recent ${perProject.toLocaleString('en-US')}${projectCount > 1 ? ' per project' : ''}`);

  // The order of the routes table lives in the address bar, so a reload or Back keeps it.
  const SORT_KEYS = ['route', 'samples', 'LCP', 'INP', 'CLS', 'FCP', 'TTFB'];
  const routeSort = $derived.by<DataTableSort>(() => {
    const key = page.url.searchParams.get('sort') ?? '';
    return SORT_KEYS.includes(key)
      ? { key, dir: page.url.searchParams.get('order') === 'asc' ? 'asc' : 'desc' }
      : { key: 'samples', dir: 'desc' };
  });
  function sortRoutes(next: DataTableSort) {
    const url = new URL(page.url);
    url.searchParams.set('sort', next.key);
    url.searchParams.set('order', next.dir);
    goto(url, { replaceState: true, keepFocus: true, noScroll: true });
  }

  // A tick (quiet) shows no loading state and keeps the numbers when the answer fails.
  async function load(quiet = false) {
    const ids = scopeIds;
    if (ids.length === 0 || !bounds) return;
    const token = ++request;
    if (!quiet) {
      loading = true;
      loadError = null;
    }
    try {
      const result = await webVitalsAPI.getSummary({
        projectId: ids.length === 1 ? ids[0] : ids,
        from: bounds.from.toISOString(),
        to: bounds.to.toISOString(),
      });
      if (token !== request) return;
      loadError = null;
      summary = result;
    } catch (e) {
      if (token !== request || quiet) return;
      summary = null;
      loadError = e instanceof Error ? e.message : 'Could not load web vitals';
    } finally {
      if (token === request) loading = false;
    }
  }

  // Reload on a project or range change. Preset ranges resolve
  // against "now", so bounds are recomputed only for a real change.
  const autoRefresh = createAutoRefresh({
    key: 'web-vitals',
    onRefresh: async (reason) => {
      // A tick never takes over a filter or page load in flight.
      if (scopeIds.length === 0 || (reason === 'auto' && loading)) return;
      bounds = resolveRange($scopeStore.range);
      await load(reason === 'auto');
    },
    disabled: () => scopeIds.length === 0,
  });

  let lastKey = '';
  $effect(() => {
    const scope = $scopeStore;
    const key = JSON.stringify([scopeIds, scope.range]);
    if (key === lastKey) return;
    lastKey = key;
    if (scopeIds.length === 0) {
      untrack(() => {
        summary = null;
      });
      return;
    }
    bounds = resolveRange(scope.range);
    untrack(() => void load());
  });
</script>

<svelte:head>
  <title>Web vitals - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <PageHeader title="Web vitals" description="Core Web Vitals reported by the browser SDK">
    {#snippet actions()}
      <RefreshControl refresh={autoRefresh} busy={loading} disabled={!projectId} />
    {/snippet}
  </PageHeader>

  {#if !projectsLoaded}
    <div class="py-16 text-center text-sm text-muted-foreground" role="status">Loading projects</div>
  {:else if projectsError}
    <EmptyState variant="error" title="Could not load projects" description={projectsError} />
  {:else if projects.length === 0}
    <EmptyState
      variant="setup"
      title="No projects yet"
      description="Create a project and connect the browser SDK to collect web vitals."
    />
  {:else}
    <div class="mb-4">
      <ScopeBar mode="multi" {projects} />
    </div>

    {#if !projectId}
      <EmptyState
        variant="no-data"
        title="No project selected"
        description="Create a project to see its web vitals."
      />
    {:else if loadError}
      <EmptyState variant="error" title="Could not load web vitals" description={loadError}>
        {#snippet actions()}
          <Button type="button" variant="outline" size="sm" onclick={() => void load()}>Retry</Button>
        {/snippet}
      </EmptyState>
    {:else if loading && !summary}
      <div class="py-16 text-center text-sm text-muted-foreground" role="status">Loading web vitals</div>
    {:else if summary && summary.sampleCount === 0}
      <EmptyState
        variant="setup"
        title="No web vitals yet"
        description="Web vitals appear when your app reports them. Install @logtide/browser and enable webVitals: true in its options, then reload this page."
      />
    {:else if summary}
      <p class="mb-4 text-sm text-muted-foreground" data-testid="sample-line">
        Based on {summary.sampleCount.toLocaleString('en-US')} samples{#if summary.truncated}
          ({truncatedHint}){/if}{#if summary.skipped > 0}
          . {summary.skipped.toLocaleString('en-US')} invalid records ignored{/if}
      </p>

      <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5" class:opacity-60={loading}>
        {#each summary.metrics as metric (metric.name)}
          <VitalCard {metric} />
        {/each}
      </div>

      <section class="mt-8 space-y-3">
        <h2 class="text-lg font-semibold">Routes</h2>
        {#if summary.routes.length === 0}
          <p class="text-sm text-muted-foreground">No route data in this time range.</p>
        {:else}
          <div class="rounded-md border">
            <RouteTable rows={summary.routes} total={summary.totalRoutes} sort={routeSort} onSort={sortRoutes} />
          </div>
        {/if}
      </section>
    {/if}
  {/if}
</div>
