<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { untrack } from 'svelte';
  import { page } from '$app/state';
  import { afterNavigate, goto } from '$app/navigation';
  import { layoutStore } from '$lib/stores/layout';
  import { serviceColors, mergeServiceOrder } from '$lib/stores/service-colors';
  import { tracesAPI, type SpanRecord, type TraceRecord } from '$lib/api/traces';
  import { createLatest } from '$lib/utils/latest';
  import { compareTraces } from '$lib/utils/trace-compare';
  import { traceDetailUrl } from '$lib/utils/trace-links';
  import { traceListHref } from '$lib/utils/trace-filters';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import RefreshControl from '$lib/components/app/RefreshControl.svelte';
  import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import Checkbox from '$lib/components/ui/checkbox/checkbox.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import Skeleton from '$lib/components/ui/skeleton/skeleton.svelte';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import CompareHeader from './CompareHeader.svelte';
  import CompareServices from './CompareServices.svelte';
  import CompareTree from './CompareTree.svelte';
  import { parseCompareParams, withCompareFilters } from './compare-url';

  const maxWidthClass = layoutStore.maxWidthClass;
  const containerPadding = layoutStore.containerPadding;

  interface Loaded {
    trace: TraceRecord;
    spans: SpanRecord[];
    total: number;
  }

  const params = $derived(parseCompareParams(page.url.searchParams));
  const sameId = $derived(params.a !== '' && params.a === params.b);

  // Filter state starts from the URL and is written back to it; every other param is left alone.
  let changedOnly = $state(untrack(() => parseCompareParams(page.url.searchParams).changed));
  let errorsOnly = $state(untrack(() => parseCompareParams(page.url.searchParams).errors));

  let loading = $state(true);
  let loadError = $state<string | null>(null);
  let missing = $state<{ a: boolean; b: boolean }>({ a: false, b: false });
  let sideA = $state<Loaded | null>(null);
  let sideB = $state<Loaded | null>(null);
  const guard = createLatest();

  const ready = $derived(params.project !== '' && params.a !== '' && params.b !== '');

  $effect(() => {
    const { a, b, project } = params;
    untrack(() => {
      if (project && a && b) void load(a, b, project);
    });
  });

  async function loadSide(id: string, projectId: string): Promise<Loaded> {
    const [trace, spanData] = await Promise.all([
      tracesAPI.getTrace(id, projectId),
      tracesAPI.getTraceSpans(id, projectId),
    ]);
    if (!trace) throw Object.assign(new Error('Trace not found'), { status: 404 });
    const spans = spanData?.spans ?? [];
    return { trace, spans, total: spanData?.total ?? spans.length };
  }

  // A tick (quiet) keeps what is on screen until the answer is there, and keeps it when the answer fails.
  async function load(a: string, b: string, projectId: string, quiet = false) {
    // The load already on its way brings the same answer.
    if (quiet && loading) return;
    const current = guard.begin();
    if (!quiet) {
      loading = true;
      loadError = null;
      missing = { a: false, b: false };
      sideA = null;
      sideB = null;
    }
    const first = loadSide(a, projectId);
    // The same trace twice is loaded once.
    const second = a === b ? first : loadSide(b, projectId);
    const [ra, rb] = await Promise.allSettled([first, second]);
    if (!current()) return;
    if (quiet) {
      // Thrown on, so the refresh control does not record a refresh.
      if (ra.status === 'rejected') throw ra.reason;
      if (rb.status === 'rejected') throw rb.reason;
      loadError = null;
    }
    const notFound = (r: PromiseSettledResult<Loaded>) =>
      r.status === 'rejected' && (r.reason as { status?: number } | null)?.status === 404;
    missing = { a: notFound(ra), b: notFound(rb) };
    if (ra.status === 'fulfilled') sideA = ra.value;
    if (rb.status === 'fulfilled') sideB = rb.value;
    const failed = [ra, rb].find((r) => r.status === 'rejected' && !notFound(r));
    if (failed && failed.status === 'rejected') {
      const reason = failed.reason;
      loadError = reason instanceof Error && reason.message ? reason.message : 'Failed to load traces';
    }
    loading = false;
  }

  const autoRefresh = createAutoRefresh({
    key: 'trace-compare',
    onRefresh: (reason) => load(params.a, params.b, params.project, reason === 'auto'),
    disabled: () => !ready,
  });

  const comparison = $derived(sideA && sideB ? compareTraces(sideA.spans, sideB.spans) : null);
  // The colours of the traces list: the project's service order first, then services only these traces have.
  $effect(() => {
    const project = params.project;
    if (project) untrack(() => void serviceColors.ensure(project));
  });
  const traceServices = $derived(
    comparison ? [...new Set(comparison.services.map((s) => s.service))].sort((x, y) => x.localeCompare(y)) : []
  );
  const serviceOrder = $derived(
    mergeServiceOrder(params.project ? ($serviceColors[params.project] ?? []) : [], traceServices)
  );
  const scaleMs = $derived(comparison ? Math.max(comparison.totals.durationA, comparison.totals.durationB, 1) : 1);
  const same = $derived(sameId || (comparison?.sameTrace ?? false));
  const truncated = $derived(
    [
      { label: 'A', side: sideA },
      { label: 'B', side: sideB },
    ].filter((x): x is { label: string; side: Loaded } => !!x.side && x.side.total > x.side.spans.length)
  );

  function writeFilters() {
    void goto(withCompareFilters(page.url, { changed: changedOnly, errors: errorsOnly }), {
      replaceState: true,
      keepFocus: true,
      noScroll: true,
    });
  }

  function open(side: 'a' | 'b', spanId: string) {
    void goto(traceDetailUrl(side === 'a' ? params.a : params.b, params.project, spanId));
  }

  // Back goes to where the user came from: the previous page when the app navigated here, else the remembered list.
  let cameFromApp = false;
  afterNavigate((nav) => {
    cameFromApp = !!nav.from;
  });

  const listHref = $derived(traceListHref(params.project));

  function onBack(e: MouseEvent) {
    if (cameFromApp && typeof history !== 'undefined' && history.length > 1) {
      e.preventDefault();
      history.back();
    }
  }
</script>

<svelte:head>
  <title>Compare traces - LogTide</title>
</svelte:head>

<div class="container mx-auto {$containerPadding} {$maxWidthClass}">
  <PageHeader title="Compare traces" description="Two traces side by side, span by span">
    {#snippet actions()}
      <RefreshControl refresh={autoRefresh} busy={loading} disabled={!ready} />
      <Button {@attach shortcutKey(PAGE_KEYS.up, 'Back to the traces')} variant="outline" size="sm" class="gap-2 max-md:h-11" href={listHref} aria-label="Back" onclick={onBack}>
        <ArrowLeft class="size-4" aria-hidden="true" />
        Back
      </Button>
    {/snippet}
  </PageHeader>

  {#if !params.project}
    <EmptyState variant="no-data" title="Select a project to compare traces" description="Open the compare page from a trace or from the traces list, so the project is known." />
  {:else if !params.a || !params.b}
    <EmptyState variant="no-data" title="Pick two traces to compare" description="Both trace ids are needed in the link." />
  {:else if loading}
    <div class="space-y-3" data-testid="compare-loading" aria-busy="true">
      <div class="grid gap-2 md:grid-cols-2">
        <Skeleton height="5.5rem" rounded="lg" />
        <Skeleton height="5.5rem" rounded="lg" />
      </div>
      <Skeleton height="7rem" rounded="lg" />
      <Skeleton height="20rem" rounded="lg" />
    </div>
  {:else if missing.a || missing.b}
    <div class="space-y-3">
      {#if missing.a}
        <EmptyState variant="error" title="Trace A was not found in this project" description="It may have been removed, or it belongs to another project." />
      {/if}
      {#if missing.b}
        <EmptyState variant="error" title="Trace B was not found in this project" description="It may have been removed, or it belongs to another project." />
      {/if}
    </div>
  {:else if loadError || !comparison || !sideA || !sideB}
    <EmptyState variant="error" title="Could not load the traces" description={loadError ?? 'Failed to load traces'}>
      {#snippet actions()}
        <Button variant="outline" size="sm" onclick={() => load(params.a, params.b, params.project)}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else}
    <div class="space-y-3">
      {#if same}
        <p class="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs" role="status">These are the same trace</p>
      {/if}
      {#each truncated as t (t.label)}
        <p class="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-text" role="status">
          <TriangleAlert class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span><strong class="font-semibold">Trace {t.label}.</strong> <span>Showing the first {t.side.spans.length.toLocaleString('en-US')} of {t.side.total.toLocaleString('en-US')} spans. Compared on the loaded spans.</span></span>
        </p>
      {/each}

      <CompareHeader a={sideA.trace} b={sideB.trace} {comparison} projectId={params.project} />
      <CompareServices rows={comparison.services} {serviceOrder} />

      <div class="flex flex-wrap items-center gap-x-5 gap-y-2" role="group" aria-label="Row filters">
        <div class="flex items-center gap-2">
          <Checkbox id="compare-changed" bind:checked={changedOnly} onCheckedChange={writeFilters} />
          <Label for="compare-changed" class="cursor-pointer text-xs">Changed only</Label>
        </div>
        <div class="flex items-center gap-2">
          <Checkbox id="compare-errors" bind:checked={errorsOnly} onCheckedChange={writeFilters} />
          <Label for="compare-errors" class="cursor-pointer text-xs">Errors only</Label>
        </div>
      </div>

      <CompareTree rows={comparison.rows} {changedOnly} {errorsOnly} {serviceOrder} {scaleMs} onOpen={open} />
    </div>
  {/if}
</div>
