<script lang="ts">
  import { Skeleton } from '$lib/components/ui/skeleton';
  import { serviceColorVar } from '$lib/utils/trace-tree';
  import type { TraceFacets, TraceFacetValue } from '$lib/api/traces';
  import SpanBadge from './SpanBadge.svelte';
  import { parseHttpMethod, methodBadgeFor } from './trace-row';
  import { canExclude, withSelected, type DurationPreset } from './facet-model';

  interface Props {
    facets: TraceFacets | null;
    loading: boolean;
    error?: string | null;
    selected: {
      services: string[];
      rootOperation?: string;
      status?: 'errors' | 'ok';
      minDuration?: number;
      maxDuration?: number;
    };
    serviceOrder: string[];
    durationPresets: DurationPreset[];
    /** True means the facets request used limit 100 instead of 20. */
    expanded: { services: boolean; operations: boolean };
    onToggleService: (value: string) => void;
    onExcludeService: (value: string) => void;
    onToggleOperation: (value: string) => void;
    onToggleStatus: (status: 'errors' | 'ok') => void;
    onDuration: (range: { minMs: number | null; maxMs: number | null }) => void;
    onExpand: (section: 'services' | 'operations', expanded: boolean) => void;
    onRetry?: () => void;
  }

  let {
    facets,
    loading,
    error = null,
    selected,
    serviceOrder,
    durationPresets,
    expanded,
    onToggleService,
    onExcludeService,
    onToggleOperation,
    onToggleStatus,
    onDuration,
    onExpand,
    onRetry,
  }: Props = $props();

  const FIRST_PAGE = 20;
  const MAX_PAGE = 100;

  let open = $state({ status: true, services: true, operations: true, duration: true });

  const serviceLimit = $derived(expanded.services ? MAX_PAGE : FIRST_PAGE);
  const operationLimit = $derived(expanded.operations ? MAX_PAGE : FIRST_PAGE);
  // Bound the facet lists first, then append selected values the list lacks.
  const serviceRows = $derived(withSelected((facets?.services ?? []).slice(0, serviceLimit), selected.services));
  const operationRows = $derived(
    withSelected(
      (facets?.operations ?? []).slice(0, operationLimit),
      selected.rootOperation ? [selected.rootOperation] : []
    )
  );
  const facetsFailed = $derived(!!error && !facets);
  const excludable = $derived(canExclude(facets?.services ?? [], serviceLimit));

  const fmt = (n: number) => n.toLocaleString('en-US');

  function commit(which: 'min' | 'max', input: HTMLInputElement) {
    const text = input.value.trim();
    const current = which === 'min' ? selected.minDuration : selected.maxDuration;
    let next: number | null;
    if (text === '') next = null;
    else if (/^\d+(\.\d+)?$/.test(text)) next = Number(text);
    else {
      input.value = current === undefined ? '' : String(current);
      return;
    }
    const min = which === 'min' ? next : (selected.minDuration ?? null);
    const max = which === 'max' ? next : (selected.maxDuration ?? null);
    if (min !== null && max !== null && min > max) {
      input.value = current === undefined ? '' : String(current);
      return;
    }
    onDuration({ minMs: min, maxMs: max });
  }

  const presetActive = (p: DurationPreset) =>
    selected.minDuration === p.minMs && selected.maxDuration === undefined;

  const rowClass = (on: boolean) =>
    `flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded px-1.5 text-left text-xs hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
      on ? 'bg-primary/10 text-primary-text' : 'text-foreground'
    }`;
  const labelClass = 'font-mono text-[10px] font-semibold uppercase tracking-wider text-muted-foreground';
</script>

{#snippet header(key: 'status' | 'services' | 'operations' | 'duration', title: string)}
  <button
    type="button"
    class="flex w-full items-center justify-between px-1.5 py-1 {labelClass} hover:text-foreground"
    aria-expanded={open[key]}
    onclick={() => (open[key] = !open[key])}
  >{title}<span aria-hidden="true">{open[key] ? '-' : '+'}</span></button>
{/snippet}

{#snippet skeletons()}
  <div class="space-y-1 px-1.5 py-1" data-testid="facet-skeleton">
    {#each [0, 1, 2, 3] as i (i)}
      <Skeleton class="h-5 w-full" />
    {/each}
  </div>
{/snippet}

{#snippet valueRow(item: TraceFacetValue, on: boolean, kind: 'service' | 'operation')}
  {@const method = kind === 'operation' ? parseHttpMethod(item.value) : null}
  <li class="group flex items-center">
    <button
      type="button"
      class={rowClass(on)}
      aria-pressed={on}
      title={item.value}
      onclick={() => (kind === 'service' ? onToggleService(item.value) : onToggleOperation(item.value))}
    >
      {#if kind === 'service'}
        <span class="size-2 shrink-0 rounded-full" style="background: {serviceColorVar(item.value, serviceOrder)}" aria-hidden="true"></span>
      {/if}
      {#if method}
        <SpanBadge badge={methodBadgeFor(method.method)} />
        <span class="min-w-0 flex-1 truncate font-mono text-[11px]">{method.path}</span>
      {:else}
        <span class="min-w-0 flex-1 truncate {kind === 'operation' ? 'font-mono text-[11px]' : ''}">{item.value}</span>
      {/if}
      <span class="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">{fmt(item.count)}</span>
    </button>
    {#if kind === 'service' && excludable}
      <button
        type="button"
        class="ml-0.5 hidden h-6 shrink-0 [@media(hover:none)]:inline-flex rounded px-1.5 text-[10px] text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:inline-flex group-hover:inline-flex group-focus-within:inline-flex"
        aria-label="Exclude {item.value}"
        onclick={() => onExcludeService(item.value)}
      >Exclude</button>
    {/if}
  </li>
{/snippet}

{#snippet list(
  rows: TraceFacetValue[],
  raw: TraceFacetValue[],
  kind: 'service' | 'operation',
  section: 'services' | 'operations'
)}
  {#if loading && !facets}
    {@render skeletons()}
  {:else if rows.length === 0}
    <p class="px-1.5 py-1 text-xs text-muted-foreground">No values</p>
  {:else}
    <ul class="space-y-px">
      {#each rows as item (item.value)}
        {@render valueRow(
          item,
          kind === 'service' ? selected.services.includes(item.value) : selected.rootOperation === item.value,
          kind
        )}
      {/each}
    </ul>
    {#if raw.length >= MAX_PAGE && expanded[section]}
      <p class="px-1.5 py-1 text-[11px] text-muted-foreground">Showing the top {MAX_PAGE}</p>
    {:else if raw.length >= FIRST_PAGE && !expanded[section]}
      <button type="button" class="px-1.5 py-1 text-[11px] text-primary-text hover:underline" aria-label="Show more {section}" onclick={() => onExpand(section, true)}>Show more</button>
    {:else if expanded[section] && raw.length > FIRST_PAGE}
      <button type="button" class="px-1.5 py-1 text-[11px] text-primary-text hover:underline" aria-label="Show fewer {section}" onclick={() => onExpand(section, false)}>Show fewer</button>
    {/if}
  {/if}
{/snippet}

<aside class="w-[240px] shrink-0 space-y-3 overflow-y-auto border-r border-border p-2" aria-label="Trace filters">
  {#if error}
    <div class="space-y-2 rounded-md border border-border p-2 text-xs" role="alert">
      <p class="text-destructive-text">{error}</p>
      <button type="button" class="rounded border border-border px-2 py-1 hover:bg-muted" onclick={() => onRetry?.()}>Retry</button>
    </div>
  {/if}

  {#if !facetsFailed}
  <section>
    {@render header('status', 'Status')}
    {#if open.status}
      {#if loading && !facets}
        {@render skeletons()}
      {:else}
        <ul class="space-y-px">
          {#each [{ key: 'errors', label: 'Error', count: facets?.status.error ?? 0 }, { key: 'ok', label: 'OK', count: facets?.status.ok ?? 0 }] as const as s (s.key)}
            <li class="flex">
              <button type="button" class={rowClass(selected.status === s.key)} aria-pressed={selected.status === s.key} onclick={() => onToggleStatus(s.key)}>
                <span class="min-w-0 flex-1 truncate">{s.label}</span>
                <span class="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">{fmt(s.count)}</span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  </section>

  <section>
    {@render header('services', 'Service')}
    {#if open.services}
      {@render list(serviceRows, facets?.services ?? [], 'service', 'services')}
    {/if}
  </section>

  <section>
    {@render header('operations', 'Operation')}
    {#if open.operations}
      {@render list(operationRows, facets?.operations ?? [], 'operation', 'operations')}
    {/if}
  </section>

  {/if}

  <section>
    {@render header('duration', 'Duration')}
    {#if open.duration}
      <div class="flex flex-wrap gap-1 px-1.5 py-1">
        {#each durationPresets as p (p.id)}
          <button
            type="button"
            class="h-6 rounded border px-1.5 font-mono text-[11px] {presetActive(p) ? 'border-primary bg-primary/10 text-primary-text' : 'border-border text-muted-foreground hover:bg-muted'}"
            aria-pressed={presetActive(p)}
            onclick={() => onDuration(presetActive(p) ? { minMs: null, maxMs: null } : { minMs: p.minMs, maxMs: null })}
          >{p.label}</button>
        {/each}
      </div>
      <div class="flex items-center gap-1 px-1.5 py-1">
        <input
          type="text"
          inputmode="decimal"
          aria-label="Minimum duration (ms)"
          placeholder="min ms"
          class="h-6 w-full min-w-0 rounded border border-border bg-background px-1.5 font-mono text-[11px] tabular-nums"
          value={selected.minDuration ?? ''}
          onchange={(e) => commit('min', e.currentTarget)}
        />
        <input
          type="text"
          inputmode="decimal"
          aria-label="Maximum duration (ms)"
          placeholder="max ms"
          class="h-6 w-full min-w-0 rounded border border-border bg-background px-1.5 font-mono text-[11px] tabular-nums"
          value={selected.maxDuration ?? ''}
          onchange={(e) => commit('max', e.currentTarget)}
        />
      </div>
    {/if}
  </section>
</aside>
