<script lang="ts">
  import ListFilter from '@lucide/svelte/icons/list-filter';
  import Ban from '@lucide/svelte/icons/ban';
  import List from '@lucide/svelte/icons/list';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn, DataTableSort } from '$lib/components/app/data-table';
  import type { SpanAggregateGroup } from '$lib/api/traces';
  import { serviceColorVar } from '$lib/utils/trace-tree';
  import { toastStore } from '$lib/stores/toast';
  import AnalyzeError from './AnalyzeError.svelte';
  import EstimatedHint from './EstimatedHint.svelte';
  import { fewSamplesTitle, storedTotal } from './estimated';
  import {
    MEASURES,
    groupBlockReason,
    formatMeasure,
    groupKey,
    groupLabel,
    groupName,
    measureValue,
    valueText,
    type GroupDim,
    type MeasureId,
  } from './analyze-model';

  interface Props {
    groups: SpanAggregateGroup[];
    totalGroups: number;
    percentiles: 'exact' | 'approximate';
    /** The response is estimated (some group is); the groups say which ones. */
    estimated?: boolean;
    measure: MeasureId;
    dims: GroupDim[];
    loading: boolean;
    error?: string | null;
    /** The error is a query timeout. */
    timedOut?: boolean;
    serviceOrder: string[];
    onRetry?: () => void;
    onFilter: (group: SpanAggregateGroup) => void;
    onExclude: (group: SpanAggregateGroup) => void;
    onViewSpans: (group: SpanAggregateGroup) => void;
  }

  let {
    groups,
    totalGroups,
    percentiles,
    estimated = false,
    measure,
    dims,
    loading,
    error = null,
    timedOut = false,
    serviceOrder,
    onRetry,
    onFilter,
    onExclude,
    onViewSpans,
  }: Props = $props();

  const API_CAP_HINT_AT = 10_000;
  const PERCENTILES: MeasureId[] = ['p50', 'p95', 'p99'];

  let sort = $state<DataTableSort | undefined>(undefined);

  const rows = $derived.by(() => {
    if (!sort) return groups;
    const { key, dir } = sort;
    const sign = dir === 'asc' ? 1 : -1;
    const dimIndex = key.startsWith('dim') ? Number(key.slice(3)) : -1;
    const value = (g: SpanAggregateGroup): number | string =>
      dimIndex >= 0 ? (g.values[dimIndex] ?? '') : measureValue(g, key as MeasureId);
    return [...groups].sort((a, b) => {
      const x = value(a);
      const y = value(b);
      const order = typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number);
      return order * sign;
    });
  });

  const showEstimated = $derived(estimated || groups.some((g) => g.estimated === true));
  const stored = $derived(storedTotal(groups));
  /** Title of a percentile cell of a group with few stored spans (the stored number, never the estimate). */
  const few = (group: SpanAggregateGroup, id: MeasureId) =>
    PERCENTILES.includes(id) ? fewSamplesTitle(group.stored) : undefined;

  const maxMeasure = $derived(groups.reduce((max, g) => Math.max(max, measureValue(g, measure)), 0));

  function barPercent(group: SpanAggregateGroup): number {
    const value = measureValue(group, measure);
    if (value <= 0 || maxMeasure <= 0) return 0;
    // never invisible for a small non-zero value
    return Math.max(2, Math.round((value / maxMeasure) * 1000) / 10);
  }

  // Why an action is not available (the tooltip of the disabled button); null when it works. Nothing is sent for a
  // group the filters cannot express exactly, and no filter is dropped silently.
  const filterReason = (g: SpanAggregateGroup) => groupBlockReason(dims, g.values, 'filter');
  const excludeReason = (g: SpanAggregateGroup) =>
    // The group that lacks the attribute would need the exists clause, which also matches object values.
    g.values.includes(null) && dims.some((d) => 'attribute' in d)
      ? 'Spans without the attribute cannot be excluded here.'
      : groupBlockReason(dims, g.values, 'exclude');
  const openSpans = (g: SpanAggregateGroup) => act(filterReason(g), () => onViewSpans(g));

  const measureLabel = (id: MeasureId) => MEASURES.find((m) => m.id === id)?.label ?? id;
  const headerFor = (id: MeasureId) =>
    percentiles === 'approximate' && PERCENTILES.includes(id) ? `${measureLabel(id)} (approximate)` : measureLabel(id);

  /** A blocked action stays focusable (aria-disabled) and says why when used: a tooltip never reaches a phone. */
  function act(reason: string | null, run: () => void) {
    if (reason === null) run();
    else toastStore.info(reason);
  }

  const ACTION_CLASS =
    'inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted-foreground';
  const NUMBER_CLASS = 'w-px whitespace-nowrap text-right tabular-nums';
  const TEXT_CLASS = 'w-full max-w-0 min-w-[7rem]';

  // Snippets declared in this template are typed by the compiler's own Snippet; the column type wants the public one.
  const asCell = (snippet: unknown) => snippet as DataTableColumn<SpanAggregateGroup>['cell'];

  const measureCells: Record<MeasureId, DataTableColumn<SpanAggregateGroup>['cell']> = {
    count: asCell(cCount),
    errorRate: asCell(cErrorRate),
    avg: asCell(cAvg),
    p50: asCell(cP50),
    p95: asCell(cP95),
    p99: asCell(cP99),
  };

  const columns = $derived<DataTableColumn<SpanAggregateGroup>[]>([
    ...dims.map((dim, i) => ({
      key: `dim${i}`,
      header: groupLabel(dim),
      sortable: true,
      class: TEXT_CLASS,
      cell: asCell(i === 0 ? dim0Cell : dim1Cell),
    })),
    ...MEASURES.map((m) => ({
      key: m.id,
      header: headerFor(m.id),
      sortable: true,
      class: NUMBER_CLASS,
      cell: measureCells[m.id],
    })),
    { key: 'actions', header: 'Actions', class: 'w-px whitespace-nowrap text-right', cell: asCell(actionsCell) },
  ]);

  const footnote = $derived.by(() => {
    if (groups.length === 0) return null;
    if (totalGroups >= API_CAP_HINT_AT) {
      return `Showing the top ${groups.length.toLocaleString('en-US')} of at least ${totalGroups.toLocaleString('en-US')} groups`;
    }
    if (totalGroups > groups.length) {
      return `Showing ${groups.length.toLocaleString('en-US')} of ${totalGroups.toLocaleString('en-US')} groups`;
    }
    return null;
  });
</script>

{#snippet dimValue(group: SpanAggregateGroup, index: number)}
  {@const value = group.values[index] ?? null}
  <span class="flex min-w-0 items-center gap-2">
    {#if index === 0 && dims[0] && 'field' in dims[0] && dims[0].field === 'service' && value !== null}
      <span
        class="size-2.5 shrink-0 rounded-full"
        style="background-color: {serviceColorVar(value, serviceOrder)}"
        aria-hidden="true"
      ></span>
    {/if}
    <span class="min-w-0 truncate {value === null || value === '' ? 'italic text-muted-foreground' : ''}" title={value === null && dims[index] && 'attribute' in dims[index] ? 'Spans without this attribute, and spans whose value is an object, an array or null' : valueText(value)}>
      {valueText(value)}
    </span>
  </span>
{/snippet}

{#snippet dim0Cell(group: SpanAggregateGroup)}{@render dimValue(group, 0)}{/snippet}
{#snippet dim1Cell(group: SpanAggregateGroup)}{@render dimValue(group, 1)}{/snippet}

{#snippet measureValueCell(group: SpanAggregateGroup, id: MeasureId)}
  <!-- The bar sits at the left edge of the cell and the number at the right edge, so the bar does not move with the width of the number. -->
  <span class="flex items-center gap-2" data-measure-cell>
    {#if id === measure}
      <span class="hidden h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-muted sm:inline-block" aria-hidden="true">
        <span data-testid="measure-bar" class="block h-full rounded-full bg-primary" style="width: {barPercent(group)}%"></span>
      </span>
    {/if}
    <span class="ml-auto {few(group, id) ? 'text-muted-foreground' : ''}" title={few(group, id)}>{formatMeasure(measureValue(group, id), id, { estimated: group.estimated })}</span>
  </span>
{/snippet}

{#snippet cCount(group: SpanAggregateGroup)}{@render measureValueCell(group, 'count')}{/snippet}
{#snippet cErrorRate(group: SpanAggregateGroup)}{@render measureValueCell(group, 'errorRate')}{/snippet}
{#snippet cAvg(group: SpanAggregateGroup)}{@render measureValueCell(group, 'avg')}{/snippet}
{#snippet cP50(group: SpanAggregateGroup)}{@render measureValueCell(group, 'p50')}{/snippet}
{#snippet cP95(group: SpanAggregateGroup)}{@render measureValueCell(group, 'p95')}{/snippet}
{#snippet cP99(group: SpanAggregateGroup)}{@render measureValueCell(group, 'p99')}{/snippet}

{#snippet actionsCell(group: SpanAggregateGroup)}
  {@const name = groupName(group.values)}
  <span class="-my-0.5 inline-flex items-center gap-0.5">
    <button
      type="button"
      class={ACTION_CLASS}
      aria-label="Filter to {name}"
      title={filterReason(group) ?? 'Filter to this'}
      aria-disabled={filterReason(group) !== null}
      onclick={() => act(filterReason(group), () => onFilter(group))}
    >
      <ListFilter class="size-3.5" aria-hidden="true" />
    </button>
    <button
      type="button"
      class={ACTION_CLASS}
      aria-label="Exclude {name}"
      title={excludeReason(group) ?? 'Exclude'}
      aria-disabled={excludeReason(group) !== null}
      onclick={() => act(excludeReason(group), () => onExclude(group))}
    >
      <Ban class="size-3.5" aria-hidden="true" />
    </button>
    <button
      type="button"
      class={ACTION_CLASS}
      aria-label="View spans of {name}"
      title={filterReason(group) ?? 'View spans'}
      aria-disabled={filterReason(group) !== null}
      onclick={() => openSpans(group)}
    >
      <List class="size-3.5" aria-hidden="true" />
    </button>
  </span>
{/snippet}

{#snippet mobileRow(group: SpanAggregateGroup)}
  {@const name = groupName(group.values)}
  <div class="min-w-0 space-y-1.5">
    <p class="flex min-w-0 items-center gap-2 text-sm font-medium" title={name}>
      {#if dims[0] && 'field' in dims[0] && dims[0].field === 'service' && typeof group.values[0] === 'string'}
        <span
          class="size-2.5 shrink-0 rounded-full"
          style="background-color: {serviceColorVar(group.values[0], serviceOrder)}"
          aria-hidden="true"
          data-testid="service-dot"
        ></span>
      {/if}
      <span class="min-w-0 truncate">{name}</span>
    </p>
    <dl class="grid grid-cols-3 gap-x-3 gap-y-1 text-xs">
      {#each MEASURES as m (m.id)}
        <div class="min-w-0">
          <dt class="text-muted-foreground">{headerFor(m.id)}</dt>
          <dd class="tabular-nums {m.id === measure ? 'font-medium' : ''} {few(group, m.id) ? 'text-muted-foreground' : ''}" title={few(group, m.id)}>{formatMeasure(measureValue(group, m.id), m.id, { estimated: group.estimated })}</dd>
        </div>
      {/each}
    </dl>
    <div class="flex flex-wrap gap-2 pt-1">
      <button type="button" class="h-9 rounded-md border px-3 text-xs aria-disabled:opacity-40" title={filterReason(group) ?? undefined} aria-disabled={filterReason(group) !== null} onclick={() => act(filterReason(group), () => onFilter(group))}>Filter to this</button>
      <button type="button" class="h-9 rounded-md border px-3 text-xs aria-disabled:opacity-40" title={excludeReason(group) ?? undefined} aria-disabled={excludeReason(group) !== null} onclick={() => act(excludeReason(group), () => onExclude(group))}>Exclude</button>
      <button type="button" class="h-9 rounded-md border px-3 text-xs aria-disabled:opacity-40" title={filterReason(group) ?? undefined} aria-disabled={filterReason(group) !== null} onclick={() => openSpans(group)}>View spans</button>
    </div>
  </div>
{/snippet}

{#snippet emptyRows()}No spans match{/snippet}

{#if error}
  <AnalyzeError message={error} {timedOut} {onRetry} />
{:else}
  <ListPanel label="Groups" count={groups.length} noun={['group', 'groups']} {loading}>
    <DataTable
      {columns}
      {rows}
      rowKey={(g: SpanAggregateGroup) => groupKey(g.values)}
      {loading}
      bind:sort
      empty={emptyRows as never}
      mobileRow={mobileRow as never}
      rowLabel={(g: SpanAggregateGroup) => groupName(g.values)}
      onRowClick={openSpans}
    />
    {#snippet footer()}
      {#if footnote && !loading}
        <p class="text-xs text-muted-foreground">{footnote}</p>
      {/if}
      {#if showEstimated && !loading}
        <EstimatedHint {stored} />
      {/if}
    {/snippet}
  </ListPanel>
{/if}
