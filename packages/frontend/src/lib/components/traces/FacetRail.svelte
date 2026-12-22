<script lang="ts">
  import { Skeleton } from '$lib/components/ui/skeleton';
  import { serviceColorVar } from '$lib/utils/trace-tree';
  import type { TraceFacets, TraceFacetValue } from '$lib/api/traces';
  import PanelLeftClose from '@lucide/svelte/icons/panel-left-close';
  import PanelLeftOpen from '@lucide/svelte/icons/panel-left-open';
  import Button from '$lib/components/ui/button/button.svelte';
  import { SelectField } from '$lib/components/ui/select';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import SpanBadge from './SpanBadge.svelte';
  import { formatDuration } from './format';
  import { parseHttpMethod, methodBadgeFor } from './trace-row';
  import { canExclude, withSelected, type DurationPreset } from './facet-model';

  interface Props {
    facets: TraceFacets | null;
    loading: boolean;
    error?: string | null;
    selected: {
      services: string[];
      touches?: string[];
      rootOperation?: string;
      status?: 'errors' | 'ok';
      minDuration?: number;
      maxDuration?: number;
    };
    serviceOrder: string[];
    /** Services of any span, for "Touches service": most of them start no trace. */
    touchServices?: string[];
    /** What the list of those services does not cover. */
    touchNote?: string | null;
    durationPresets: DurationPreset[];
    /** True means the facets request used limit 100 instead of 20. */
    expanded: { services: boolean; operations: boolean };
    onToggleService: (value: string) => void;
    onExcludeService: (value: string) => void;
    /** Keep the traces that pass through this service; '' for any. */
    onTouches?: (value: string) => void;
    onToggleOperation: (value: string) => void;
    onToggleStatus: (status: 'errors' | 'ok') => void;
    onDuration: (range: { minMs: number | null; maxMs: number | null }) => void;
    onExpand: (section: 'services' | 'operations', expanded: boolean) => void;
    onRetry?: () => void;
    /** Inside the phone sheet: full width, no collapse control. */
    embedded?: boolean;
    collapsed?: boolean;
    onToggleCollapsed?: () => void;
  }

  let {
    facets,
    loading,
    error = null,
    selected,
    serviceOrder,
    touchServices = [],
    touchNote = null,
    durationPresets,
    expanded,
    onToggleService,
    onExcludeService,
    onTouches,
    onToggleOperation,
    onToggleStatus,
    onDuration,
    onExpand,
    onRetry,
    embedded = false,
    collapsed = false,
    onToggleCollapsed,
  }: Props = $props();

  const FIRST_PAGE = 20;
  const MAX_PAGE = 100;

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
    `flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-2 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:py-1 ${
      on ? 'bg-primary/10 font-medium' : 'hover:bg-muted/60'
    }`;
  const titleClass = 'truncate text-xs font-semibold text-foreground';
  const countClass = 'shrink-0 text-xs font-normal tabular-nums text-muted-foreground';
</script>

{#snippet skeletons()}
  <div class="space-y-1 px-2 py-1" data-testid="facet-skeleton">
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
        <span class="min-w-0 flex-1 truncate font-mono text-xs">{method.path}</span>
      {:else}
        <span class="min-w-0 flex-1 truncate {kind === 'operation' ? 'font-mono text-xs' : ''}">{item.value}</span>
      {/if}
      <span class={countClass}>{fmt(item.count)}</span>
    </button>
    {#if kind === 'service' && excludable}
      <button
        type="button"
        class="ml-0.5 hidden h-6 shrink-0 [@media(hover:none)]:inline-flex items-center rounded px-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:inline-flex group-hover:inline-flex group-focus-within:inline-flex"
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
    <p class="px-2 text-xs text-muted-foreground">No values</p>
  {:else}
    <ul class="space-y-0.5">
      {#each rows as item (item.value)}
        {@render valueRow(
          item,
          kind === 'service' ? selected.services.includes(item.value) : selected.rootOperation === item.value,
          kind
        )}
      {/each}
    </ul>
    {#if raw.length >= MAX_PAGE && expanded[section]}
      <p class="px-2 py-1 text-xs text-muted-foreground">Showing the top {MAX_PAGE}</p>
    {:else if raw.length >= FIRST_PAGE && !expanded[section]}
      <button type="button" class="px-2 py-1 text-xs text-primary-text hover:underline" aria-label="Show more {section}" onclick={() => onExpand(section, true)}>Show more</button>
    {:else if expanded[section] && raw.length > FIRST_PAGE}
      <button type="button" class="px-2 py-1 text-xs text-primary-text hover:underline" aria-label="Show fewer {section}" onclick={() => onExpand(section, false)}>Show fewer</button>
    {/if}
  {/if}
{/snippet}

<aside class="shrink-0 {collapsed ? 'w-10' : embedded ? 'w-full p-3' : 'w-full'}" aria-label="Trace filters" aria-busy={loading}>
  {#if !embedded}
    <div class="flex items-center justify-between gap-2 pb-2">
      {#if !collapsed}
        <span class="text-sm font-medium text-muted-foreground">Facets</span>
      {/if}
      <Button
        variant="ghost"
        size="sm"
        class="h-8 {collapsed ? 'w-8 p-0' : 'px-2'}"
        data-key={collapsed ? undefined : 'F'}
        aria-label={collapsed ? 'Expand facets' : 'Collapse facets'}
        title="{collapsed ? 'Expand' : 'Collapse'} facets (F)"
        aria-expanded={!collapsed}
        onclick={() => onToggleCollapsed?.()}
      >
        {#if collapsed}<PanelLeftOpen />{:else}<PanelLeftClose />{/if}
      </Button>
    </div>
  {/if}

  {#if !collapsed}
  <div class="space-y-4">
  {#if error}
    <div role="alert" class="space-y-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm">
      <p class="font-medium text-destructive-text">Could not load facets</p>
      <p class="break-words text-xs text-muted-foreground">{error}</p>
      <Button variant="outline" size="sm" onclick={() => onRetry?.()}>Retry</Button>
    </div>
  {/if}

  {#if !facetsFailed}
  <section class="space-y-1 {loading && facets ? 'opacity-60' : ''}">
    <h3 class={titleClass}>Status</h3>
    {#if loading && !facets}
      {@render skeletons()}
    {:else}
      <ul class="space-y-0.5">
        {#each [{ key: 'errors', label: 'Error', badge: 'failed', count: facets?.status.error ?? 0 }, { key: 'ok', label: 'OK', badge: 'ok', count: facets?.status.ok ?? 0 }] as const as s (s.key)}
          <li class="flex">
            <button type="button" class={rowClass(selected.status === s.key)} aria-label="{s.label} ({fmt(s.count)})" aria-pressed={selected.status === s.key} onclick={() => onToggleStatus(s.key)}>
              <span class="flex min-w-0 flex-1 items-center" data-key={s.key === 'errors' && !embedded ? 'E' : undefined}><SeverityBadge kind="state" value={s.badge} /></span>
              <span class={countClass}>{fmt(s.count)}</span>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  {/if}

  <section class="space-y-1">
    <h3 class={titleClass}>Duration</h3>
    <ul class="space-y-0.5">
      {#each durationPresets as p (p.id)}
        <li class="flex">
          <button
            type="button"
            class={rowClass(presetActive(p))}
            aria-pressed={presetActive(p)}
            onclick={() => onDuration(presetActive(p) ? { minMs: null, maxMs: null } : { minMs: p.minMs, maxMs: null })}
          >
            <span class="min-w-0 flex-1 truncate">{p.label}</span>
            {#if p.id !== '1s'}<span class={countClass}>{formatDuration(p.minMs)}</span>{/if}
          </button>
        </li>
      {/each}
    </ul>
    <div class="flex items-center gap-2 px-2 pt-1">
      <input
        type="text"
        inputmode="decimal"
        aria-label="Minimum duration (ms)"
        placeholder="min ms"
        class="h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-xs tabular-nums placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        value={selected.minDuration ?? ''}
        onchange={(e) => commit('min', e.currentTarget)}
      />
      <span class="text-xs text-muted-foreground" aria-hidden="true">to</span>
      <input
        type="text"
        inputmode="decimal"
        aria-label="Maximum duration (ms)"
        placeholder="max ms"
        class="h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-xs tabular-nums placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        value={selected.maxDuration ?? ''}
        onchange={(e) => commit('max', e.currentTarget)}
      />
    </div>
  </section>

  {#if !facetsFailed}
  <section class="space-y-1 {loading && facets ? 'opacity-60' : ''}">
    <h3 class={titleClass}>Service</h3>
    {@render list(serviceRows, facets?.services ?? [], 'service', 'services')}
  </section>
  {/if}

  {#if onTouches && (serviceOrder.length > 0 || touchServices.length > 0 || (selected.touches?.length ?? 0) > 0)}
  <section class="space-y-1">
    <h3 class={titleClass}>Touches service</h3>
    <SelectField
      class="w-full max-md:h-11"
      size="sm"
      aria-label="Touches service"
      value={selected.touches?.[0] ?? ''}
      onValueChange={onTouches}
      options={[
        { value: '', label: 'Any service' },
        ...[...new Set([...(selected.touches ?? []), ...touchServices, ...serviceOrder])].sort().map((v) => ({ value: v, label: v })),
      ]}
    />
    <p class="px-2 text-xs text-muted-foreground">Also when the trace starts elsewhere.</p>
    {#if touchNote}<p class="px-2 text-xs text-muted-foreground">{touchNote}</p>{/if}
  </section>
  {/if}

  {#if !facetsFailed}

  <section class="space-y-1 {loading && facets ? 'opacity-60' : ''}">
    <h3 class={titleClass}>Operation</h3>
    {@render list(operationRows, facets?.operations ?? [], 'operation', 'operations')}
  </section>
  {/if}
  </div>
  {/if}
</aside>
