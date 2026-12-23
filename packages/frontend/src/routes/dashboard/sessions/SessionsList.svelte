<script lang="ts">
  import RefreshControl from '$lib/components/app/RefreshControl.svelte';
  import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
  import { untrack } from 'svelte';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { authStore } from '$lib/stores/auth';
  import { layoutStore } from '$lib/stores/layout';
  import { currentOrganization } from '$lib/stores/organization';
  import { scopeStore, resolveRange } from '$lib/stores/scope';
  import { ProjectsAPI } from '$lib/api/projects';
  import { sessionsAPI, type SessionSummary } from '$lib/api/sessions';
  import { formatDuration } from '$lib/utils/format-duration';
  import { resolveScopeIds } from '$lib/utils/scope-ids';

  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ScopeBar from '$lib/components/app/ScopeBar.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import CopyButton from '$lib/components/app/CopyButton.svelte';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import SessionFilters from '$lib/components/sessions/SessionFilters.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import Button from '$lib/components/ui/button/button.svelte';

  import { BrandIcon, browserBrand, osBrand } from '$lib/components/brand';

  const PAGE_SIZE = 25;

  // Layout
  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-8 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  // Projects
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

  // Filters live in the URL (errors, service); local state mirrors them.
  function readErrors(): '' | '0' | '1' {
    const v = page.url.searchParams.get('errors');
    return v === '1' || v === '0' ? v : '';
  }
  let errors = $state<'' | '0' | '1'>(readErrors());
  let service = $state(page.url.searchParams.get('service') ?? '');

  // External navigation (back button, links) updates the filters.
  $effect(() => {
    const nextErrors = readErrors();
    const nextService = page.url.searchParams.get('service') ?? '';
    untrack(() => {
      if (nextErrors !== errors) errors = nextErrors;
      if (nextService !== service) service = nextService;
    });
  });

  function handleFilterChange(patch: { service?: string; errors?: '' | '0' | '1' }) {
    if (patch.service !== undefined) service = patch.service;
    if (patch.errors !== undefined) errors = patch.errors;
    const url = new URL(page.url);
    if (service) url.searchParams.set('service', service);
    else url.searchParams.delete('service');
    if (errors) url.searchParams.set('errors', errors);
    else url.searchParams.delete('errors');
    goto(url, { replaceState: true, keepFocus: true, noScroll: true });
  }

  // Data
  let sessions = $state<SessionSummary[]>([]);
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let nextCursor = $state<string | undefined>(undefined);
  let cursors = $state<(string | undefined)[]>([undefined]);
  let pageIndex = $state(0);
  let bounds: { from: Date; to: Date } | null = null;
  let request = 0;

  // Empty selection = every project of the organization.
  let scopeIds = $derived(resolveScopeIds($scopeStore.projectIds, projects));
  let projectNames = $derived(new Map(projects.map((p) => [p.id, p.name])));
  let multiProject = $derived(scopeIds.length > 1);

  // A tick (quiet) shows no loading state and keeps the rows when the answer fails.
  async function load(quiet = false) {
    const ids = scopeIds;
    if (ids.length === 0 || !bounds) return;
    const token = ++request;
    if (!quiet) {
      loading = true;
      loadError = null;
    }
    try {
      const result = await sessionsAPI.listSessions({
        projectId: ids,
        from: bounds.from.toISOString(),
        to: bounds.to.toISOString(),
        hasErrors: errors === '' ? undefined : errors === '1',
        service: service || undefined,
        limit: PAGE_SIZE,
        cursor: cursors[pageIndex],
      });
      if (token !== request) return;
      loadError = null;
      sessions = result.sessions;
      nextCursor = result.nextCursor;
    } catch (e) {
      if (token !== request || quiet) return;
      sessions = [];
      nextCursor = undefined;
      loadError = e instanceof Error ? e.message : 'Could not load sessions';
    } finally {
      if (token === request) loading = false;
    }
  }

  // Reload on any change of project, range or filters. Preset ranges
  // resolve against "now", so bounds are recomputed only for a real change.
  let lastBaseKey = '';
  $effect(() => {
    const scope = $scopeStore;
    const ids = scopeIds;
    const key = JSON.stringify([ids, scope.range, errors, service]);
    if (key === lastBaseKey) return;
    lastBaseKey = key;
    if (ids.length === 0) {
      untrack(() => {
        sessions = [];
        nextCursor = undefined;
      });
      return;
    }
    bounds = resolveRange(scope.range);
    untrack(() => {
      cursors = [undefined];
      pageIndex = 0;
      void load();
    });
  });

  // Refresh starts again from the newest sessions with a window that ends now. A tick leaves a reader
  // who went to a later page alone.
  const autoRefresh = createAutoRefresh({
    key: 'sessions',
    onRefresh: async (reason) => {
      if (scopeIds.length === 0) return;
      // A tick never takes over a filter or page load in flight.
      if (reason === 'auto' && (pageIndex > 0 || loading)) return;
      bounds = resolveRange($scopeStore.range);
      cursors = [undefined];
      pageIndex = 0;
      await load(reason === 'auto');
    },
    disabled: () => scopeIds.length === 0,
  });

  function goNext() {
    if (!nextCursor || loading) return;
    cursors = [...cursors.slice(0, pageIndex + 1), nextCursor];
    pageIndex += 1;
    void load();
  }

  function goPrevious() {
    if (pageIndex === 0 || loading) return;
    pageIndex -= 1;
    void load();
  }

  function sessionHref(s: SessionSummary): string {
    return `/dashboard/sessions/${encodeURIComponent(s.sessionId)}?project=${encodeURIComponent(s.projectId)}`;
  }

  function shortId(id: string): string {
    return id.length > 16 ? `${id.slice(0, 8)}...${id.slice(-4)}` : id;
  }

  function deviceText(s: SessionSummary): string {
    return [s.os, s.device].filter(Boolean).join(' / ');
  }

  // Optional columns appear only when at least one row in the page has a value.
  let hasBrowser = $derived(sessions.some((s) => s.browser));
  let hasDevice = $derived(sessions.some((s) => s.os || s.device));
  let hasEntry = $derived(sessions.some((s) => s.entryUrl));
  let hasUser = $derived(sessions.some((s) => s.user));

  // The snippet type resolved from this file differs nominally from the one in
  // DataTableColumn (two copies of the svelte types), hence the cast.
  const asCell = (snippet: unknown) => snippet as DataTableColumn<SessionSummary>['cell'];

  let columns = $derived.by(() => {
    const cols: DataTableColumn<SessionSummary>[] = [
      { key: 'session', header: 'Session', main: true, cell: asCell(sessionCell) },
      ...(multiProject ? [{ key: 'project', header: 'Project', priority: 5, cell: asCell(projectCell) }] : []),
      { key: 'started', header: 'Started', priority: 2, fold: 'plain', cell: asCell(startedCell) },
      { key: 'duration', header: 'Duration', priority: 4, fold: 'plain', cell: asCell(durationCell) },
      { key: 'events', header: 'Events', priority: 3, class: 'text-right', cell: asCell(eventsCell) },
      { key: 'errors', header: 'Errors', priority: 1, fold: (s) => (s.errorCount > 0 ? `${s.errorCount.toLocaleString('en-US')} ${s.errorCount === 1 ? 'error' : 'errors'}` : null), cell: asCell(errorsCell) },
      { key: 'service', header: 'Service', priority: 6, cell: asCell(serviceCell) },
    ];
    if (hasBrowser) cols.push({ key: 'browser', header: 'Browser', priority: 8, fold: (s) => s.browser, cell: asCell(browserCell) });
    if (hasDevice) cols.push({ key: 'device', header: 'OS and device', priority: 9, fold: (s) => deviceText(s), cell: asCell(deviceCell) });
    if (hasEntry) cols.push({ key: 'entry', header: 'Entry URL', priority: 10, fold: (s) => s.entryUrl, cell: asCell(entryCell) });
    if (hasUser) cols.push({ key: 'user', header: 'User', priority: 7, fold: (s) => s.user, cell: asCell(userCell) });
    return cols;
  });

  let filtersActive = $derived(errors !== '' || service !== '');
</script>

{#snippet sessionCell(s: SessionSummary)}
  <span class="inline-flex items-center gap-1">
    <a
      href={sessionHref(s)}
      class="font-mono text-sm text-primary-text hover:underline"
      title={s.sessionId}>{shortId(s.sessionId)}</a
    >
    <CopyButton value={s.sessionId} ariaLabel="Copy session ID" />
  </span>
{/snippet}

{#snippet projectCell(s: SessionSummary)}
  <span class="whitespace-nowrap">{projectNames.get(s.projectId) ?? s.projectId}</span>
{/snippet}

{#snippet startedCell(s: SessionSummary)}
  <Timestamp value={s.firstEvent} precision="second" />
{/snippet}

{#snippet durationCell(s: SessionSummary)}
  <span class="whitespace-nowrap">{formatDuration(s.durationMs)}</span>
{/snippet}

{#snippet eventsCell(s: SessionSummary)}
  <span>{s.eventCount.toLocaleString('en-US')}</span>
{/snippet}

{#snippet errorsCell(s: SessionSummary)}
  {#if s.errorCount > 0}
    <span class="inline-flex items-center gap-1.5">
      <SeverityBadge kind="level" value="error" />
      <span class="text-sm">{s.errorCount.toLocaleString('en-US')}</span>
    </span>
  {/if}
{/snippet}

{#snippet serviceCell(s: SessionSummary)}
  <span>{s.service}</span>
{/snippet}

{#snippet browserCell(s: SessionSummary)}
  {@const brand = browserBrand(s.browser)}
  <span class="inline-flex items-center gap-2 whitespace-nowrap">
    {#if brand}<BrandIcon {brand} />{/if}
    {s.browser ?? ''}
  </span>
{/snippet}

{#snippet deviceCell(s: SessionSummary)}
  {@const brand = osBrand(s.os)}
  <span class="inline-flex items-center gap-2 whitespace-nowrap">
    {#if brand}<BrandIcon {brand} />{/if}
    {deviceText(s)}
  </span>
{/snippet}

{#snippet entryCell(s: SessionSummary)}
  <span class="block truncate font-mono text-xs" title={s.entryUrl}>{s.entryUrl ?? ''}</span>
{/snippet}

{#snippet userCell(s: SessionSummary)}
  <span>{s.user ?? ''}</span>
{/snippet}

<svelte:head>
  <title>Sessions - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <PageHeader title="Sessions" description="Browser sessions recorded by the SDK">
    {#snippet actions()}
      {#if projects.length > 0}<ScopeBar mode="multi" {projects} />{/if}
      <RefreshControl refresh={autoRefresh} busy={loading} disabled={scopeIds.length === 0} />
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
      description="Create a project and connect the browser SDK to record sessions."
    />
  {:else}
    <div class="mb-4">
      <SessionFilters {service} {errors} onChange={handleFilterChange} />
    </div>

    {#if loadError}
      <EmptyState variant="error" title="Could not load sessions" description={loadError}>
        {#snippet actions()}
          <Button type="button" variant="outline" size="sm" onclick={() => void load()}>Retry</Button>
        {/snippet}
      </EmptyState>
    {:else if !loading && sessions.length === 0}
      {#if filtersActive}
        <EmptyState
          variant="no-results"
          title="No sessions match these filters"
          description={nextCursor
            ? 'None of the newest sessions match. Older sessions in this range have not been checked yet.'
            : 'Try a wider time range or clear the filters.'}
        >
          {#snippet actions()}
            {#if nextCursor}
              <Button type="button" variant="outline" size="sm" onclick={goNext}>Keep searching</Button>
            {/if}
          {/snippet}
        </EmptyState>
      {:else}
        <EmptyState
          variant="setup"
          title="No sessions in this time range"
          description="Sessions appear when the browser SDK sends logs with a session ID. Set up @logtide/browser in your app, then reload this page."
        />
      {/if}
    {:else}
      <!-- The API pages with a cursor and gives no total. -->
      <ListPanel label="Sessions" noun={['session', 'sessions']} {loading}>
        <DataTable
          {columns}
          rows={sessions}
          rowKey={(s: SessionSummary) => `${s.projectId}:${s.sessionId}`}
          rowHref={sessionHref}
          {loading}
        />
        {#snippet footer()}
      <div class="flex items-center justify-between text-sm text-muted-foreground">
        <span>Page {(pageIndex + 1).toLocaleString('en-US')}</span>
        <div class="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={pageIndex === 0 || loading} onclick={goPrevious}>
            Previous
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={!nextCursor || loading} onclick={goNext}>
            Next
          </Button>
        </div>
      </div>
        {/snippet}
      </ListPanel>
    {/if}
  {/if}
</div>
