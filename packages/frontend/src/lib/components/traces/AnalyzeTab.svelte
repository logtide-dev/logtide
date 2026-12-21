<script lang="ts">
  import { untrack } from 'svelte';
  import X from '@lucide/svelte/icons/x';
  import BellPlus from '@lucide/svelte/icons/bell-plus';
  import { SelectField } from '$lib/components/ui/select';
  import { Button } from '$lib/components/ui/button';
  import { tracesAPI, type SpanAggregateGroup } from '$lib/api/traces';
  import { sameScope, scopeKey, scopeList, scopeParam } from '$lib/utils/trace-scope';
  import {
    toAggregateQuery,
    toHeatmapQuery,
    toSpanListQuery,
    type FilterChip,
    type TraceUrlFilters,
  } from '$lib/utils/trace-filters';
  import { activeAnalyzeChips } from './analyze-chips';
  import { createAnalyzeData, type AnalyzeData } from './analyze-data.svelte';
  import { createAnalyzeState } from './analyze-state.svelte';
  import { MEASURES, groupKey, isMeasureId, type VizId } from './analyze-model';
  import {
    currentForSeed,
    spanAlertFromView,
    type CreateAlertSeed,
  } from '$lib/components/alerts/span/span-alert-model';
  import type { HeatmapSelection } from './heatmap-model';
  import AnalyzeError from './AnalyzeError.svelte';
  import AnalyzeSeries from './AnalyzeSeries.svelte';
  import AnalyzeTable from './AnalyzeTable.svelte';
  import GroupByPicker from './GroupByPicker.svelte';
  import SpanHeatmap from './SpanHeatmap.svelte';
  import SpanList from './SpanList.svelte';
  import TraceQueryBar from './TraceQueryBar.svelte';

  const DAY_MS = 86_400_000;
  const MAX_RANGE_DAYS = 31;
  const MAX_ATTRIBUTE_RANGE_DAYS = 7;
  const VIEWS: Array<{ id: VizId; label: string }> = [
    { id: 'series', label: 'Series' },
    { id: 'table', label: 'Table' },
    { id: 'heatmap', label: 'Heatmap' },
  ];

  interface Props {
    /** The projects in scope; an empty list (or null) means the projects are not known yet. */
    projectId: string | string[] | null;
    range: { from: Date; to: Date };
    filters: TraceUrlFilters;
    list: { patch: (p: Partial<TraceUrlFilters>) => void };
    serviceOrder: string[];
    /** Answers kept by the page, so leaving the tab and coming back asks for nothing that has not changed. */
    data?: AnalyzeData;
    /** The range is over the limit: go to the longest relative range that fits. */
    onUsePreset: (preset: '7d' | '30d') => void;
    /**
     * A heatmap drag: the page makes one navigation of the range together with `patch`
     * (page 1 included) and tells `paused` while it is under way.
     */
    onApplyRange: (from: Date, to: Date, patch: Partial<TraceUrlFilters>) => void;
    /** A range or refresh navigation is pending: load nothing until it lands, so no request mixes old and new state. */
    paused?: boolean;
    /** Bumped by the page on a refresh; the signatures carry it, so an unchanged range is asked for again. */
    refreshKey?: number;
    /** The last bump of `refreshKey` came from an auto-refresh tick: reload without a loading state. */
    quietRefresh?: boolean;
    onPeek: (traceId: string, spanId: string) => void;
    /** Opens the span alert dialog with this view; without it the page offers no alerts. */
    onCreateAlert?: (seed: CreateAlertSeed) => void;
    /** The one project an alert would watch; null (several projects, none) disables the button. */
    alertProjectId?: string | null;
  }

  let { projectId, range, filters, list, serviceOrder, data: given, onApplyRange,
    onUsePreset, paused = false, refreshKey = 0, quietRefresh = false, onPeek, onCreateAlert, alertProjectId = null }: Props = $props();

  const data = untrack(() => given ?? createAnalyzeData());
  const analyze = createAnalyzeState({ filters: () => filters, patch: (p) => list.patch(p) });

  const viz = $derived(analyze.viz);
  const hasAttributeGroup = $derived(analyze.dims.some((d) => 'attribute' in d));
  const spanMs = $derived(range.to.getTime() - range.from.getTime());
  const aggregateLimitDays = $derived(hasAttributeGroup ? MAX_ATTRIBUTE_RANGE_DAYS : MAX_RANGE_DAYS);
  const aggregateTooLong = $derived(spanMs > aggregateLimitDays * DAY_MS);
  const wideTooLong = $derived(spanMs > MAX_RANGE_DAYS * DAY_MS);

  // What each area asked for is its signature; peek, span and tab changes are not in any of them.
  const asSeries = $derived(viz === 'series');
  const scopeIds = $derived(scopeList(projectId));
  const hasScope = $derived(scopeIds.length > 0);
  const aggregateQuery = $derived(hasScope ? toAggregateQuery(filters, range, scopeParam(scopeIds), asSeries) : null);
  const heatmapQuery = $derived(hasScope ? toHeatmapQuery(filters, range, scopeParam(scopeIds)) : null);
  const listQuery = $derived(hasScope ? toSpanListQuery(filters, range, scopeParam(scopeIds), filters.page) : null);
  const aggregateSlot = $derived(asSeries ? data.series : data.table);
  const heatmapSlot = $derived(data.heatmap);
  // Answers of another project (a switch while a request was out) are not shown: a click would open them under this one.
  const own = <T,>(slot: { data: T | null; meta: { projectId: string | string[] } | null }): T | null =>
    slot.meta && sameScope(slot.meta.projectId, scopeIds) ? slot.data : null;
  const aggregateData = $derived(own(aggregateSlot));
  const heatmapData = $derived(own(heatmapSlot));

  // The signature carries the refresh counter, so a refresh asks again even for an unchanged range.
  const asked = () => ({ projectId: scopeParam(scopeIds), from: range.from, to: range.to });
  const sigOf = (q: unknown) => `${JSON.stringify(q)}|${refreshKey}`;

  function loadAggregate(force = false, quiet = false) {
    const q = aggregateQuery;
    if (!q) return;
    const run = () => tracesAPI.aggregateSpans(q);
    if (force) aggregateSlot.reload(sigOf(q), run, asked());
    else aggregateSlot.ensure(sigOf(q), run, asked(), quiet);
  }
  function loadHeatmap(force = false, quiet = false) {
    const q = heatmapQuery;
    if (!q) return;
    const run = () => tracesAPI.getSpanHeatmap(q);
    if (force) data.heatmap.reload(sigOf(q), run, asked());
    else data.heatmap.ensure(sigOf(q), run, asked(), quiet);
  }
  function loadList(force = false, quiet = false) {
    const q = listQuery;
    if (!q) return;
    const run = () => tracesAPI.searchSpans(q);
    if (force) data.list.reload(sigOf(q), run, asked());
    else data.list.ensure(sigOf(q), run, asked(), quiet);
  }

  /** Tells an effect whether this run of it is an auto-refresh tick, not a filter or view change. */
  function tickWatcher(): () => boolean {
    let seen = untrack(() => refreshKey);
    return () => {
      const bumped = refreshKey !== seen;
      seen = refreshKey;
      return quietRefresh && bumped;
    };
  }
  const aggregateTick = tickWatcher();
  const heatmapTick = tickWatcher();
  const listTick = tickWatcher();

  $effect(() => {
    const quiet = aggregateTick();
    if (paused || viz === 'heatmap' || aggregateTooLong || !aggregateQuery) return;
    untrack(() => loadAggregate(false, quiet));
  });
  $effect(() => {
    const quiet = heatmapTick();
    if (paused || viz !== 'heatmap' || wideTooLong || !heatmapQuery) return;
    untrack(() => loadHeatmap(false, quiet));
  });
  $effect(() => {
    const quiet = listTick();
    if (paused || !filters.spansOpen || wideTooLong || !listQuery) return;
    untrack(() => loadList(false, quiet));
  });

  // Attribute keys for the picker: the last 7 days at most, cached per project and window.
  function loadKeys() {
    if (!hasScope) return Promise.resolve([]);
    const id = scopeParam(scopeIds);
    const end = range.to;
    const start = new Date(Math.max(range.from.getTime(), end.getTime() - MAX_ATTRIBUTE_RANGE_DAYS * DAY_MS));
    return data.loadKeys(`${scopeKey(scopeIds)}|${start.getTime()}|${end.getTime()}`, {
      projectId: id,
      from: start.toISOString(),
      to: end.toISOString(),
    });
  }

  // The legend isolation belongs to the groups on screen; a tick keeps it while its group is there.
  let isolated = $state<string | null>(null);
  $effect(() => {
    void data.series.loads;
    isolated = null;
  });

  let showErrors = $state(false);
  let focusedSpanId = $state<string | null>(null);

  const chips = $derived(activeAnalyzeChips(filters));
  const filtersActive = $derived(chips.length > 0 || !!filters.attr);

  function clearAll() {
    list.patch({
      services: [],
      operation: undefined,
      status: undefined,
      spanStatuses: [],
      kinds: [],
      minDuration: undefined,
      maxDuration: undefined,
      attr: undefined,
    });
  }

  function onSelect(sel: HeatmapSelection) {
    onApplyRange(sel.from, sel.to, analyze.heatmapPatch(sel, showErrors));
  }

  const groups = $derived<SpanAggregateGroup[]>(aggregateData?.groups ?? []);
  const emptyRange = $derived(
    !!aggregateData && !aggregateSlot.loading && !aggregateSlot.error && groups.length === 0 && !filtersActive,
  );
  const approximate = $derived(
    aggregateData?.percentiles === 'approximate' && ['p50', 'p95', 'p99'].includes(analyze.measure),
  );
  const listData = $derived(own(data.list));
  const headCount = $derived.by(() => {
    if (viz === 'heatmap' || !aggregateData) return null;
    const n = aggregateData.totalGroups;
    return `${n.toLocaleString('en-US')} ${n === 1 ? 'group' : 'groups'}`;
  });

  function createAlert() {
    if (!alertProjectId || !onCreateAlert) return;
    const seed = spanAlertFromView({ filters, dims: analyze.dims, measure: analyze.measure, projectId: alertProjectId });
    onCreateAlert({ ...seed, current: currentForSeed(groups[0] ?? null, analyze.measure, spanMs) });
  }
  const buttonClass =
    'h-9 px-3 text-sm font-medium first:rounded-l-md last:rounded-r-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11';
</script>

{#snippet tooLong(days: number)}
  <div role="alert" class="flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center">
    <p class="text-sm font-medium">The range is too long for this view</p>
    <p class="max-w-md text-xs text-muted-foreground">
      This view reads at most {days} days{days === MAX_ATTRIBUTE_RANGE_DAYS ? ' when grouping by an attribute' : ''}.
    </p>
    <Button variant="outline" size="sm" onclick={() => onUsePreset(days === MAX_ATTRIBUTE_RANGE_DAYS ? '7d' : '30d')}>
      Use the last {days === MAX_ATTRIBUTE_RANGE_DAYS ? 7 : 30} days
    </Button>
  </div>
{/snippet}

<div class="space-y-4">
  <div>
      <TraceQueryBar
        attr={filters.attr ?? ''}
        {chips}
        onAttr={(attr) => list.patch({ attr: attr || undefined })}
        onClearChip={(chip: FilterChip) => list.patch(chip.clear)}
        onClearAll={clearAll}
        onJumpToTrace={() => {}}
        showTraceJump={false}
      />
  </div>

  {#if !hasScope}
    <p class="py-24 text-center text-muted-foreground">No project to analyze spans for</p>
  {:else}
    <section aria-label="Analysis" class="min-w-0 rounded-lg border bg-card text-card-foreground">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
        <div class="flex min-h-8 items-center gap-x-3 text-sm">
          {#if headCount}<span class="font-medium tabular-nums">{headCount}</span>{/if}
        </div>
        <div class="flex flex-wrap items-center gap-2 max-md:w-full" data-testid="analyze-controls">
          <GroupByPicker value={filters.groupBy} {loadKeys} onChange={analyze.setGroupBy} />
          {#if viz !== 'heatmap'}
            <SelectField
              class="h-9 w-[7.5rem] max-md:h-11"
              aria-label="Measure"
              value={analyze.measure}
              onValueChange={(v) => {
                if (isMeasureId(v)) analyze.setMeasure(v);
              }}
              options={MEASURES.map((m) => ({ value: m.id, label: m.label }))}
            />
          {:else}
            <Button
              variant={showErrors ? 'secondary' : 'outline'}
              size="sm"
              class="max-md:h-11"
              aria-pressed={showErrors}
              onclick={() => (showErrors = !showErrors)}
            >
              Errors
            </Button>
          {/if}
          {#if onCreateAlert}
            <Button
              variant="outline"
              size="sm"
              class="h-9 gap-1.5 max-md:h-11"
              disabled={!alertProjectId}
              title={alertProjectId ? undefined : 'Alerts watch one project at a time'}
              onclick={createAlert}
            >
              <BellPlus class="size-4" aria-hidden="true" />
              Create alert
            </Button>
          {/if}
          <div role="group" aria-label="View" class="inline-flex rounded-md border border-border">
            {#each VIEWS as v (v.id)}
              <button
                type="button"
                class="{buttonClass} {viz === v.id ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground'}"
                aria-pressed={viz === v.id}
                onclick={() => analyze.setViz(v.id)}
              >
                {v.label}
              </button>
            {/each}
          </div>
        </div>
      </div>
      <div class="p-3">
      {#if viz === 'heatmap'}
        {#if wideTooLong}
          {@render tooLong(MAX_RANGE_DAYS)}
        {:else}
          <SpanHeatmap
            data={heatmapData}
            from={heatmapSlot.meta?.from ?? range.from}
            to={heatmapSlot.meta?.to ?? range.to}
            loading={data.heatmap.loading}
            error={data.heatmap.error}
            timedOut={data.heatmap.timedOut}
            {showErrors}
            {onSelect}
            onRetry={() => loadHeatmap(true)}
          />
        {/if}
      {:else if aggregateTooLong}
        {@render tooLong(aggregateLimitDays)}
      {:else if emptyRange}
        <p class="rounded-lg border border-dashed px-4 py-10 text-center text-sm text-muted-foreground">
          No spans in this range
        </p>
      {:else if viz === 'series'}
        <AnalyzeSeries
          groups={aggregateData ? groups : []}
          measure={analyze.measure}
          bucketSeconds={aggregateData?.bucketSeconds ?? 3600}
          dims={analyze.dims}
          {serviceOrder}
          estimated={aggregateData?.estimated === true}
          loading={aggregateSlot.loading}
          error={aggregateSlot.error}
          timedOut={aggregateSlot.timedOut}
          isolated={groups.some((g) => groupKey(g.values) === isolated) ? isolated : null}
          from={aggregateSlot.meta?.from ?? range.from}
          to={aggregateSlot.meta?.to ?? range.to}
          onIsolate={(key) => (isolated = key)}
          onRetry={() => loadAggregate(true)}
        />
      {:else}
        <AnalyzeTable
          {groups}
          totalGroups={aggregateData?.totalGroups ?? 0}
          percentiles={aggregateData?.percentiles ?? 'exact'}
          estimated={aggregateData?.estimated === true}
          measure={analyze.measure}
          dims={analyze.dims}
          loading={aggregateSlot.loading}
          error={aggregateSlot.error}
          timedOut={aggregateSlot.timedOut}
          {serviceOrder}
          onRetry={() => loadAggregate(true)}
          onFilter={(g) => analyze.applyGroup('filter', analyze.dims, g.values)}
          onExclude={(g) => analyze.applyGroup('exclude', analyze.dims, g.values)}
          onViewSpans={(g) => analyze.applyGroup('view', analyze.dims, g.values)}
        />
      {/if}
      {#if viz === 'series' && approximate}
        <p class="mt-1 text-xs text-muted-foreground">Percentiles are approximate on this storage engine.</p>
      {/if}
      </div>
    </section>

    {#if filters.spansOpen}
      <section aria-label="Spans" class="min-w-0 rounded-lg border bg-card text-card-foreground">
        <div class="flex min-h-8 items-center justify-between gap-2 border-b px-3 py-2">
          <h2 class="text-sm font-medium tabular-nums">
            {listData ? `${listData.total.toLocaleString('en-US')} ${listData.total === 1 ? 'span' : 'spans'}` : 'Spans'}
          </h2>
          <Button variant="ghost" size="sm" class="gap-1" onclick={() => list.patch({ spansOpen: false })}>
            <X class="size-3.5" aria-hidden="true" />
            Hide spans
          </Button>
        </div>
        <div class="p-3">
        {#if wideTooLong}
          {@render tooLong(MAX_RANGE_DAYS)}
        {:else}
          <SpanList
            spans={listData?.spans ?? []}
            total={listData?.total ?? 0}
            page={filters.page}
            loading={data.list.loading}
            error={data.list.error}
            timedOut={data.list.timedOut}
            {serviceOrder}
            focusedId={focusedSpanId}
            projectId={scopeIds.length === 1 ? scopeIds[0] : undefined}
            sortBy={filters.sortBy}
            sortOrder={filters.sortOrder}
            onSort={(sortBy, sortOrder) => list.patch({ sortBy, sortOrder })}
            onPageChange={(p) => list.patch({ page: p })}
            onOpen={(span) => onPeek(span.trace_id, span.span_id)}
            onFocus={(id) => (focusedSpanId = id)}
            onRetry={() => loadList(true)}
          />
        {/if}
        </div>
      </section>
    {/if}
  {/if}
</div>
