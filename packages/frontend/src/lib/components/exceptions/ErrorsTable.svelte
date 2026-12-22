<script lang="ts">
  import type { ErrorGroup } from '@logtide/shared';
  import type { Snippet } from 'svelte';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn, DataTableSort } from '$lib/components/app/data-table';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Avatar from '$lib/components/app/Avatar.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import { SelectField } from '$lib/components/ui/select';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { isMobile } from '$lib/stores/media-query';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import ErrorStatusBadges from './ErrorStatusBadges.svelte';
  import ErrorSparkline from './ErrorSparkline.svelte';
  import IssueBadge from '$lib/components/errors/IssueBadge.svelte';
  import { buildErrorDetailHref } from './error-group-links';
  import { DEFAULT_ERRORS_LIST_STATE, type ErrorsListState } from './errors-url-state';

  type WidenPreset = '24h' | '7d' | '30d';

  interface Props {
    groups: ErrorGroup[];
    /** How many there are over all pages. */
    total?: number;
    /** The pages, at the foot of the card. */
    footer?: Snippet;
    trends: Record<string, number[]>;
    loading: boolean;
    error: string | null;
    selected?: string[];
    sort: DataTableSort;
    state: ErrorsListState;
    rangePhrase: string;
    /** Current scope query string, appended to detail links. */
    scopeSearch?: string;
    onRetry: () => void;
    onWidenRange: (preset: WidenPreset) => void;
    onShowAllStatuses: () => void;
    onClearFilters: () => void;
    /** Called with the new sort key; only descending order is supported. */
    onSort: (key: string) => void;
  }

  let {
    groups,
    total = groups.length,
    footer,
    trends,
    loading,
    error,
    selected = $bindable([]),
    sort,
    state,
    rangePhrase,
    scopeSearch = '',
    onRetry,
    onWidenRange,
    onShowAllStatuses,
    onClearFilters,
    onSort,
  }: Props = $props();

  const WIDEN: { preset: WidenPreset; label: string }[] = [
    { preset: '24h', label: 'Last 24 hours' },
    { preset: '7d', label: 'Last 7 days' },
    { preset: '30d', label: 'Last 30 days' },
  ];

  const hasFilters = $derived(
    state.search !== '' ||
      state.language !== '' ||
      state.assignee !== '' ||
      state.service !== '' ||
      state.status !== DEFAULT_ERRORS_LIST_STATE.status
  );
  const nonStatusFilters = $derived(
    state.search !== '' || state.language !== '' || state.assignee !== '' || state.service !== ''
  );
  const isNoData = $derived(state.status === 'all' && !nonStatusFilters);

  // Phones have no column headers, so sorting moves to a select (descending only).
  const SORT_OPTIONS = [
    { value: 'last_seen', label: 'Last seen' },
    { value: 'first_seen', label: 'First seen' },
    { value: 'events', label: 'Most events' },
  ];

  const selectedSet = $derived(new Set(selected));
  const allSelected = $derived(groups.length > 0 && groups.every((g) => selectedSet.has(g.id)));
  const someSelected = $derived(!allSelected && groups.some((g) => selectedSet.has(g.id)));

  function toggleRow(id: string, on: boolean) {
    selected = on ? [...selected.filter((s) => s !== id), id] : selected.filter((s) => s !== id);
  }

  function toggleAll(on: boolean) {
    const ids = new Set(groups.map((g) => g.id));
    selected = on ? [...selected.filter((s) => !ids.has(s)), ...ids] : selected.filter((s) => !ids.has(s));
  }

  const emptyTitle = $derived(isNoData ? 'No errors yet' : `No errors match ${rangePhrase}`);

  const hrefOf = (g: ErrorGroup) => buildErrorDetailHref(g.id, scopeSearch);

  /** Where it happens, as one line of quiet text. */
  const placeOf = (g: ErrorGroup) => [g.projectName, (g.affectedServices ?? []).join(', ')].filter(Boolean).join(' / ');

  // Template snippets are typed against a duplicate Snippet declaration; cast once here.
  const asCell = (snippet: unknown) => snippet as DataTableColumn<ErrorGroup>['cell'];

  const columns: DataTableColumn<ErrorGroup>[] = [
    { key: 'error', header: 'Error', main: true, cell: asCell(errorCell) },
    { key: 'state', header: 'State', priority: 1, fold: 'plain', cell: asCell(stateCell) },
    { key: 'trend', header: 'Trend', priority: 6, fold: false, class: 'w-28', cell: asCell(trendCell) },
    { key: 'events', header: 'Events', sortable: true, priority: 3, class: 'text-right', cell: asCell(eventsCell) },
    { key: 'last_seen', header: 'Last seen', sortable: true, priority: 2, cell: asCell(lastSeenCell) },
    { key: 'first_seen', header: 'First seen', sortable: true, priority: 5, cell: asCell(firstSeenCell) },
    { key: 'assignee', header: 'Assignee', priority: 4, fold: (g) => (g.assignedTo ? g.assignedToName || g.assignedToEmail : null), cell: asCell(assigneeCell) },
  ];
</script>

{#snippet errorCell(g: ErrorGroup)}
  {@const place = placeOf(g)}
  <div class="min-w-0">
    <div class="flex items-center gap-2">
      <a
        href={hrefOf(g)}
        class="truncate rounded-sm font-mono text-sm font-semibold hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {g.exceptionType}
      </a>
      {#if g.issue}<span class="flex shrink-0 items-center"><IssueBadge issue={g.issue} /></span>{/if}
    </div>
    {#if g.exceptionMessage}
      <p class="truncate text-sm">{g.exceptionMessage}</p>
    {/if}
    {#if place}<p class="truncate text-xs text-muted-foreground" data-testid="error-place">{place}</p>{/if}
  </div>
{/snippet}

{#snippet stateCell(g: ErrorGroup)}
  <ErrorStatusBadges group={g} />
{/snippet}

{#snippet trendCell(g: ErrorGroup)}
  <ErrorSparkline
    counts={trends[g.id] ?? []}
    label="Events over time {rangePhrase} for {g.exceptionType}"
  />
{/snippet}

{#snippet eventsCell(g: ErrorGroup)}
  <span class="tabular-nums">{g.occurrenceCount.toLocaleString('en-US')}</span>
{/snippet}

{#snippet lastSeenCell(g: ErrorGroup)}
  <Timestamp value={g.lastSeen} relative />
{/snippet}

{#snippet firstSeenCell(g: ErrorGroup)}
  <Timestamp value={g.firstSeen} relative />
{/snippet}

{#snippet assigneeCell(g: ErrorGroup)}
  {#if g.assignedTo}
    <span class="inline-flex items-center gap-2">
      <Avatar name={g.assignedToName ?? ''} email={g.assignedToEmail ?? undefined} size="sm" />
      <span class="text-sm">{g.assignedToName || g.assignedToEmail}</span>
    </span>
  {:else}
    <span class="text-sm text-muted-foreground">Unassigned</span>
  {/if}
{/snippet}

{#if error}
  <EmptyState variant="error" title="Could not load errors" description={error}>
    {#snippet actions()}
      <Button variant="outline" size="sm" onclick={onRetry}>Retry</Button>
    {/snippet}
  </EmptyState>
{:else if !loading && groups.length === 0}
  <EmptyState
    variant={isNoData ? 'no-data' : 'no-results'}
    title={emptyTitle}
    description={isNoData
      ? `Nothing was seen ${rangePhrase}. Errors appear here when exceptions are detected in your logs.`
      : 'Try a wider time range or different filters.'}
  >
    {#snippet actions()}
      {#each WIDEN as w (w.preset)}
        <Button variant="outline" size="sm" onclick={() => onWidenRange(w.preset)}>{w.label}</Button>
      {/each}
      {#if state.status !== 'all'}
        <Button variant="outline" size="sm" onclick={onShowAllStatuses}>Show all statuses</Button>
      {/if}
      {#if hasFilters}
        <Button variant="ghost" size="sm" onclick={onClearFilters}>Clear filters</Button>
      {/if}
      {#if isNoData}
        <a
          href="https://logtide.dev/docs/getting-started"
          target="_blank"
          rel="noopener noreferrer"
          class="text-sm text-primary-text hover:underline"
        >
          Connect your app
        </a>
      {/if}
    {/snippet}
  </EmptyState>
{:else}
<ListPanel label="Errors" count={total} noun={['error', 'errors']} note="Seen {rangePhrase}" {loading} {footer}>
{#if $isMobile}
  <div class="space-y-3">
    <div class="flex items-end gap-3">
      <label class="grid flex-1 gap-1 text-xs font-medium text-muted-foreground">
        Sort by
        <SelectField
          class="h-11 w-full px-3 text-sm font-normal text-foreground"
          value={sort.key}
          options={SORT_OPTIONS}
          onValueChange={onSort}
        />
      </label>
      <label class="flex h-11 shrink-0 items-center gap-2 rounded-md border bg-background px-3 text-sm">
        <Checkbox
          aria-label="Select all errors on this page"
          checked={allSelected}
          indeterminate={someSelected}
          disabled={loading}
          onCheckedChange={(v) => toggleAll(v === true)}
        />
        All
      </label>
    </div>
    {#if loading && groups.length === 0}
      <div class="space-y-2" aria-busy="true">
        {#each [0, 1, 2, 3, 4] as i (i)}
          <div class="h-24 animate-pulse rounded-lg border bg-muted/40"></div>
        {/each}
      </div>
    {:else}
      <ul data-testid="errors-list" class="overflow-hidden rounded-lg border bg-card {loading ? 'opacity-60' : ''}">
        {#each groups as g (g.id)}
          <li class="flex items-start gap-3 border-b px-3 py-3 last:border-b-0 {selectedSet.has(g.id) ? 'bg-muted/50' : ''}">
            <Checkbox
              class="mt-0.5"
              aria-label="Select {g.exceptionType}"
              checked={selectedSet.has(g.id)}
              onCheckedChange={(v) => toggleRow(g.id, v === true)}
            />
            <a
              href={hrefOf(g)}
              class="flex min-w-0 flex-1 items-start gap-2 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span class="block min-w-0 flex-1">
              <span class="flex items-start justify-between gap-2">
                <span class="min-w-0 break-all font-mono text-sm font-semibold">{g.exceptionType}</span>
                <span class="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {g.occurrenceCount.toLocaleString('en-US')}
                  {g.occurrenceCount === 1 ? 'event' : 'events'}
                </span>
              </span>
              {#if g.exceptionMessage}
                <span class="mt-0.5 line-clamp-2 break-words text-sm text-muted-foreground">{g.exceptionMessage}</span>
              {/if}
              <span class="mt-2 flex flex-wrap items-center gap-1">
                <ErrorStatusBadges group={g} />
                {#if g.issue}<IssueBadge issue={g.issue} link={false} />{/if}
              </span>
              <span class="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                <span>Last seen <Timestamp value={g.lastSeen} relative /></span>
                {#if placeOf(g)}
                  <span aria-hidden="true">&middot;</span>
                  <span class="min-w-0 break-words">{placeOf(g)}</span>
                {/if}
                <span aria-hidden="true">&middot;</span>
                <span class="truncate">{g.assignedTo ? g.assignedToName || g.assignedToEmail : 'Unassigned'}</span>
              </span>
              </span>
              <ChevronRight class="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </a>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
{:else}
  <DataTable
    {columns}
    rows={groups}
    rowKey={(g) => g.id}
    rowHref={hrefOf}
    {loading}
    selectable
    bind:selected
    bind:sort={() => sort, (v) => {
      if (v && v.key !== sort.key) onSort(v.key);
    }}
  />
{/if}
</ListPanel>
{/if}
