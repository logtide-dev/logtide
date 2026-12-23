<script lang="ts">
  import type { WebVitalName } from '@logtide/shared';
  import type { WebVitalRouteRow } from '$lib/api/web-vitals';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn, DataTableSort } from '$lib/components/app/data-table';
  import { ratingTone, formatVitalValue, RATING_LABELS } from './format';

  interface Props {
    rows: WebVitalRouteRow[];
    /** Routes seen in the samples, of which `rows` holds the busiest. */
    total?: number;
    sort?: DataTableSort;
    onSort?: (sort: DataTableSort) => void;
  }

  const SHOWN = 20;

  let { rows, total = rows.length, sort = { key: 'samples', dir: 'desc' }, onSort }: Props = $props();

  /** A route without the measure goes last in either direction. */
  const value = (r: WebVitalRouteRow, key: string): number | null =>
    key === 'samples' ? r.samples : (r.metrics[key as WebVitalName]?.p75 ?? null);

  const sorted = $derived.by(() => {
    const direction = sort.dir === 'asc' ? 1 : -1;
    return [...rows]
      .sort((a, b) => {
        if (sort.key === 'route') return direction * a.route.localeCompare(b.route);
        const x = value(a, sort.key);
        const y = value(b, sort.key);
        if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
        return direction * (x - y) || a.route.localeCompare(b.route);
      })
      .slice(0, SHOWN);
  });
  const fmt = (n: number) => n.toLocaleString('en-US');

  // The snippet type resolved from this file differs nominally from the one in
  // DataTableColumn (two copies of the svelte types), hence the cast.
  const asCell = (snippet: unknown) => snippet as DataTableColumn<WebVitalRouteRow>['cell'];

  const columns = $derived<DataTableColumn<WebVitalRouteRow>[]>([
    { key: 'route', header: 'Route', sortable: true, main: true, cell: asCell(routeCell) },
    { key: 'samples', header: 'Samples', sortable: true, priority: 4, class: 'text-right', cell: asCell(samplesCell) },
    { key: 'LCP', header: 'LCP', sortable: true, priority: 1, cell: asCell(lcpCell) },
    { key: 'INP', header: 'INP', sortable: true, priority: 2, cell: asCell(inpCell) },
    { key: 'CLS', header: 'CLS', sortable: true, priority: 3, cell: asCell(clsCell) },
    { key: 'FCP', header: 'FCP', sortable: true, priority: 5, cell: asCell(fcpCell) },
    { key: 'TTFB', header: 'TTFB', sortable: true, priority: 6, cell: asCell(ttfbCell) },
  ]);
</script>

{#snippet routeCell(r: WebVitalRouteRow)}
  <span class="block truncate font-mono text-xs" title={r.route}>{r.route}</span>
{/snippet}

{#snippet samplesCell(r: WebVitalRouteRow)}
  <span class="tabular-nums">{r.samples.toLocaleString('en-US')}</span>
{/snippet}

{#snippet vital(r: WebVitalRouteRow, name: WebVitalName)}
  {@const m = r.metrics[name]}
  {#if m}
    <span
      data-testid="route-vital"
      data-rating={m.rating}
      title="{RATING_LABELS[m.rating]}, {m.samples.toLocaleString('en-US')} samples"
      class="inline-flex rounded-md border px-1.5 py-0.5 text-xs font-medium tabular-nums {ratingTone(m.rating).badge}"
    >
      {formatVitalValue(name, m.p75)}
    </span>
  {:else}
    <span class="text-muted-foreground" aria-label="No data">-</span>
  {/if}
{/snippet}

{#snippet lcpCell(r: WebVitalRouteRow)}{@render vital(r, 'LCP')}{/snippet}
{#snippet inpCell(r: WebVitalRouteRow)}{@render vital(r, 'INP')}{/snippet}
{#snippet clsCell(r: WebVitalRouteRow)}{@render vital(r, 'CLS')}{/snippet}
{#snippet fcpCell(r: WebVitalRouteRow)}{@render vital(r, 'FCP')}{/snippet}
{#snippet ttfbCell(r: WebVitalRouteRow)}{@render vital(r, 'TTFB')}{/snippet}

<ListPanel label="Routes" count={total} noun={['route', 'routes']}>
  <DataTable
    {columns}
    rows={sorted}
    rowKey={(r: WebVitalRouteRow) => r.route}
    bind:sort={() => sort, (next) => next && onSort?.(next)}
  />
  {#snippet footer()}
    <p class="text-xs text-muted-foreground" data-testid="routes-count">
      {fmt(sorted.length)} of {fmt(total)} {total === 1 ? 'route' : 'routes'}.
      {#if total > rows.length}Sorted among the {fmt(rows.length)} with most samples.{/if}
      Numbers and UUIDs in a path show as :id.
    </p>
  {/snippet}
</ListPanel>
