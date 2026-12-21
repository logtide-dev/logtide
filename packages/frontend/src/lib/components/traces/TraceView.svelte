<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { addFieldClause } from '@logtide/shared';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { serviceColors } from '$lib/stores/service-colors';
  import {
    tracesAPI,
    type TraceRecord,
    type SpanRecord,
    type TraceErrorGroup,
  } from '$lib/api/traces';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Spinner from '$lib/components/Spinner.svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import TraceHeader from './TraceHeader.svelte';
  import type { CreateAlertSeed } from '$lib/components/alerts/span/span-alert-model';
  import TraceToolbar from './TraceToolbar.svelte';
  import TraceMinimap from './TraceMinimap.svelte';
  import TraceWaterfall from './TraceWaterfall.svelte';
  import TraceFlameGraph from './TraceFlameGraph.svelte';
  import TraceStatsTab from './TraceStatsTab.svelte';
  import SpanDetailPanel from './SpanDetailPanel.svelte';
  import DockResizer from './DockResizer.svelte';
  import { clampDockWidth, readDockWidth, saveDockWidth } from './dock-width';
  import { createTraceViewState, type TraceViewMode } from './trace-view-state.svelte';
  import { createSpanRanks } from './span-rank.svelte';
  import { createLatest } from '$lib/utils/latest';
  import { toastStore } from '$lib/stores/toast';
  import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
  import { readTraceListParams, traceListHref } from '$lib/utils/trace-filters';
  import { traceDetailUrl, traceLogsUrl } from '$lib/utils/trace-links';
  import { isMobile } from '$lib/stores/media-query';
  import { shortcutsStore, type ShortcutCategory } from '$lib/stores/shortcuts';
  import { formatKey } from '$lib/utils/keyboard';
  import * as Dialog from '$lib/components/ui/dialog';

  interface Props {
    traceId: string;
    projectId: string;
    /**
     * Inside the peek sheet. Read once per mount: no page header, no title, no
     * ?span= or ?view= read or write (span and view live in component state),
     * no back button, its own scroll container, and none of the keys the list owns.
     */
    embedded?: boolean;
    /** Embedded only: the selected span id, or null when the span panel closes. */
    onSpanChange?: (spanId: string | null) => void;
    /** Embedded only: shows a Close action on the not-available state. */
    onClose?: () => void;
    /** Embedded only: what the span panel's attribute filter does; nothing when omitted (the view never navigates). */
    onFilterTraces?: (path: string, value: unknown, negate: boolean) => void;
    /** Embedded only: a span to select once the trace has loaded; an unknown id selects nothing. */
    initialSpanId?: string;
    /** Opens the span alert dialog for the root operation of the trace; the header offers no alert without it. */
    onCreateAlert?: (seed: CreateAlertSeed) => void;
  }

  let { traceId, projectId, embedded: embeddedProp = false, initialSpanId, onSpanChange, onClose, onFilterTraces, onCreateAlert }: Props = $props();
  const embedded = untrack(() => embeddedProp);
  let rootEl = $state<HTMLElement | null>(null);

  const maxWidthClass = layoutStore.maxWidthClass;
  const containerPadding = layoutStore.containerPadding;

  const VIEWS: TraceViewMode[] = ['waterfall', 'flame', 'stats'];

  let trace = $state<TraceRecord | null>(null);
  let spans = $state<SpanRecord[]>([]);
  let errorGroups = $state<TraceErrorGroup[]>([]);
  let loading = $state(true);
  let loadError = $state<string | null>(null);
  // The trace is really gone (404 or an empty answer), as opposed to a load that failed.
  let notFound = $state(false);
  let total = $state(0);
  // False until ?span= and ?view= were applied for the loaded trace, so the
  // url writer below never wipes them before they were read.
  let urlReady = $state(false);
  // What this page last wrote, so a write is never judged against a url that has not caught up yet.
  let lastWritten: string | null = null;
  // Embedded: what onSpanChange last heard, so only real changes are reported.
  let lastEmitted: string | null = null;

  // Pins are stored per project and read once at creation: the state is rebuilt
  // whenever the project changes and never exists without a real project id.
  const viewState = $derived(
    projectId
      ? createTraceViewState({
          spans: () => spans,
          trace: () => trace,
          total: () => total,
          projectId: () => projectId,
          projectServices: () => $serviceColors[projectId] ?? [],
        })
      : null,
  );

  // Colours are per project: load the project's service list once, the state picks it up when it lands.
  $effect(() => {
    if (projectId) void serviceColors.ensure(projectId);
  });

  // The "vs same operation" rank cache lives per trace and project.
  const ranks = $derived.by(() => {
    void traceId;
    void projectId;
    return createSpanRanks(
      () => projectId,
      () => trace?.start_time ?? '',
    );
  });

  let areaEl = $state<HTMLElement | null>(null);
  let areaWidth = $state(0);
  /** From the top of the area to the bottom of the window with nothing scrolled: the panel beside it ends on screen. */
  let areaRoom = $state(0);
  const AREA_MARGIN = 16;

  function scrollParent(el: HTMLElement): Element {
    for (let at = el.parentElement; at; at = at.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(at).overflowY)) return at;
    }
    return document.scrollingElement ?? document.documentElement;
  }

  $effect(() => {
    const el = areaEl;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      areaWidth = el.clientWidth;
      const top = el.getBoundingClientRect().top + scrollParent(el).scrollTop;
      areaRoom = Math.round(window.innerHeight - top - (embedded ? 0 : AREA_MARGIN));
    };
    // The header above changes height when its facts wrap or arrive late.
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.previousElementSibling) observer.observe(el.previousElementSibling);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  });

  let dockWidth = $state(readDockWidth());

  /** The first span that names the conversation this trace is a turn of. */
  const conversationId = $derived.by(() => {
    for (const span of spans) {
      const id = span.attributes?.['gen_ai.conversation.id'];
      if (typeof id === 'string' && id !== '') return id;
    }
    return null;
  });

  // ---- keyboard shortcuts ----
  // Registered in the 'traces' scope. The global `?` opens the shared help
  // modal, which lists these by label and category; Escape is the global
  // handler plus the span panel's own listener, so it is not registered here.
  const ZOOM_STEP = 1.5;
  const PAN_FRACTION = 0.2;
  const SHORTCUT_PREFIX = embedded ? 'trace-peek:' : 'trace-detail:';
  // Keys the list page owns; the peek sheet sits over it, so none of them may be registered here.
  const LIST_KEYS = new Set(['/', 'f', 'e', 'shift+e', 'j', 'k', 'o', 'r']);

  interface Binding {
    combo: string;
    label: string;
    category: ShortcutCategory;
    /** Footer hint group: bindings of one group share a hint. */
    group: string;
    /** Only does something in the waterfall: the footer hides its hint in the other views. */
    waterfallOnly?: boolean;
    run: () => void;
  }

  const panBy = (direction: 1 | -1) => () => {
    const vs = viewState;
    if (!vs) return;
    vs.pan(direction * PAN_FRACTION * (vs.window.to - vs.window.from));
  };

  const allBindings: Binding[] = [
    {
      combo: '/',
      label: 'Search spans',
      category: 'search',
      group: 'search',
      run: () => document.querySelector<HTMLElement>('[data-trace-search]')?.focus(),
    },
    { combo: 'n', label: 'Next error span', category: 'navigation', group: 'error', run: () => viewState?.nextError() },
    { combo: 'shift+n', label: 'Previous error span', category: 'navigation', group: 'error', run: () => viewState?.prevError() },
    { combo: 'w', label: 'Zoom in on the timeline', category: 'time', group: 'zoom', run: () => viewState?.zoomBy(1 / ZOOM_STEP) },
    { combo: 's', label: 'Zoom out on the timeline', category: 'time', group: 'zoom', run: () => viewState?.zoomBy(ZOOM_STEP) },
    { combo: 'a', label: 'Pan the timeline left', category: 'time', group: 'pan', run: panBy(-1) },
    { combo: 'd', label: 'Pan the timeline right', category: 'time', group: 'pan', run: panBy(1) },
    { combo: 'f', label: 'Fit the timeline to the whole trace', category: 'time', group: 'fit', run: () => viewState?.fit() },
    {
      combo: 'e',
      label: 'Expand one level of spans',
      category: 'navigation',
      group: 'level',
      waterfallOnly: true,
      run: () => {
        if (viewState?.view === 'waterfall') viewState.expandLevel();
      },
    },
    {
      combo: 'shift+e',
      label: 'Collapse one level of spans',
      category: 'navigation',
      group: 'level',
      waterfallOnly: true,
      run: () => {
        if (viewState?.view === 'waterfall') viewState.collapseLevel();
      },
    },
    {
      combo: 'c',
      label: 'Toggle the critical path',
      category: 'actions',
      group: 'critical',
      run: () => {
        if (viewState) viewState.criticalPathOn = !viewState.criticalPathOn;
      },
    },
  ];

  const bindings = embedded ? allBindings.filter((b) => !LIST_KEYS.has(b.combo)) : allBindings;

  const HINT_ORDER: Array<[string, string]> = [
    ['search', 'search'],
    ['error', 'next / previous error'],
    ['zoom', 'zoom'],
    ['pan', 'pan'],
    ['fit', 'fit'],
    ['level', 'expand / collapse level'],
    ['critical', 'critical path'],
  ];
  const hints = HINT_ORDER.map(([group, text]) => {
    const of = bindings.filter((b) => b.group === group);
    if (of.length === 0) return null;
    return { text, waterfallOnly: of.every((b) => b.waterfallOnly), keys: of.map((b) => formatKey(b.combo)) };
  }).filter((h) => h !== null);

  /** Embedded keys act only while focus is inside the sheet that holds this view. */
  function focusInside(): boolean {
    const holder = rootEl?.closest('[role="dialog"]') ?? rootEl;
    return !!holder && holder.contains(document.activeElement);
  }

  onMount(() => {
    if (!embedded) shortcutsStore.setScope('traces');
    shortcutsStore.register(
      bindings.map((b) => ({
        id: SHORTCUT_PREFIX + b.combo,
        combo: b.combo,
        label: b.label,
        scope: 'traces' as const,
        category: b.category,
        action: embedded
          ? () => {
              if (focusInside()) b.run();
            }
          : b.run,
      })),
    );
  });

  onDestroy(() => {
    shortcutsStore.unregister(bindings.map((b) => SHORTCUT_PREFIX + b.combo));
  });

  const guard = createLatest();
  const groupsGuard = createLatest();

  // Reloads whenever the trace or the project changes (FRONTEND-BUGS #9).
  $effect(() => {
    const id = traceId;
    const pid = projectId;
    untrack(() => {
      load(id, pid);
    });
  });

  // A refresh (quiet) keeps the trace, the selection and the scroll where they are, and keeps the old
  // trace when the answer fails; a press says so, a tick stays silent.
  async function load(id: string, pid: string, quiet = false, announceFailure = false) {
    // The load already on its way brings the same answer.
    if (quiet && loading) return;
    const isCurrent = guard.begin();
    if (!quiet) {
      loading = true;
      loadError = null;
      notFound = false;
      trace = null;
      spans = [];
      errorGroups = [];
      total = 0;
      urlReady = false;
      lastWritten = null;
      lastEmitted = null;
      viewState?.reset();
    }
    if (!pid) {
      loading = false;
      return;
    }
    try {
      const [traceData, spanData] = await Promise.all([
        tracesAPI.getTrace(id, pid),
        tracesAPI.getTraceSpans(id, pid),
      ]);
      if (!isCurrent()) return;
      if (quiet && !traceData) {
        if (announceFailure) toastStore.error('This trace is no longer available');
        else throw new Error('This trace is no longer available');
        return;
      }
      loadError = null;
      notFound = !traceData;
      trace = traceData;
      spans = spanData?.spans ?? [];
      total = spanData?.total ?? spans.length;
      // Also after a refresh that brings the trace a first load could not.
      if (!urlReady) applyUrl();
    } catch (e) {
      if (!isCurrent()) return;
      if (quiet) {
        if (announceFailure) toastStore.error('Could not refresh the trace');
        // Thrown on, so the refresh control does not record a refresh.
        else throw e;
        return;
      }
      notFound = (e as { status?: number } | null)?.status === 404;
      loadError = e instanceof Error && e.message ? e.message : 'Failed to load trace';
    } finally {
      if (isCurrent()) loading = false;
    }
    if (isCurrent() && trace) loadErrorGroups(id, pid, quiet && !announceFailure);
  }

  // The page has a refresh control; the peek sheet does not, so nothing ticks there.
  const autoRefresh = createAutoRefresh({
    key: 'trace-detail',
    onRefresh: (reason) => load(traceId, projectId, true, reason === 'manual'),
    disabled: () => embedded || !projectId,
  });

  async function loadErrorGroups(id: string, pid: string, keepOnFailure = false) {
    const org = $currentOrganization;
    if (!org) return;
    const isCurrent = groupsGuard.begin();
    try {
      const groups = await tracesAPI.getErrorGroupsByTrace(id, pid, org.id);
      if (isCurrent() && id === traceId && pid === projectId) errorGroups = groups ?? [];
    } catch {
      // Optional enhancement: never break the page.
      if (isCurrent() && !keepOnFailure) errorGroups = [];
    }
  }

  // Embedded: another span asked for on the same trace is selected without loading the trace again.
  $effect(() => {
    const id = initialSpanId;
    const vs = viewState;
    if (!embedded || !vs || !urlReady || !id) return;
    untrack(() => {
      if (vs.selectedSpanId === id) return;
      vs.reveal(id);
      vs.select(id);
    });
  });

  /** Read ?view= and ?span= once the spans are in. An unknown span id stays unselected and the writer drops it. */
  function applyUrl() {
    const vs = viewState;
    if (!vs) return;
    if (embedded) {
      if (initialSpanId) {
        vs.reveal(initialSpanId);
        vs.select(initialSpanId);
      }
      urlReady = true;
      return;
    }
    const params = page.url.searchParams;
    const view = params.get('view');
    if (view && (VIEWS as string[]).includes(view)) vs.view = view as TraceViewMode;
    const span = params.get('span');
    if (span) {
      vs.reveal(span);
      vs.select(span);
    }
    urlReady = true;
  }

  /** Keep ?span= and ?view= in step with the state; every other param is left alone. */
  $effect(() => {
    const vs = viewState;
    if (!urlReady || !vs) return;
    const span = vs.selectedSpanId;
    const view = vs.view;
    if (embedded) {
      untrack(() => {
        if (span === lastEmitted) return;
        lastEmitted = span;
        onSpanChange?.(span);
      });
      return;
    }
    untrack(() => {
      const next = new URL(page.url);
      if (span) next.searchParams.set('span', span);
      else next.searchParams.delete('span');
      if (view !== 'waterfall') next.searchParams.set('view', view);
      else next.searchParams.delete('view');
      const target = `${next.pathname}${next.search}${next.hash}`;
      const known = lastWritten ?? `${page.url.pathname}${page.url.search}${page.url.hash}`;
      if (target === known) return;
      lastWritten = target;
      goto(target, { replaceState: true, keepFocus: true, noScroll: true });
    });
  });

  const selectedSpan = $derived(
    viewState ? (viewState.spans.find((s) => s.span_id === viewState.selectedSpanId) ?? null) : null,
  );

  const listHref = $derived(traceListHref(projectId));

  const shortId = $derived(traceId.length > 8 ? traceId.slice(0, 8) : traceId);

  const shareLink = $derived.by(() => {
    const path = traceDetailUrl(traceId, projectId, viewState?.selectedSpanId, viewState?.view);
    return typeof window === 'undefined' ? path : `${window.location.origin}${path}`;
  });

  function filterTraces(path: string, value: unknown, negate: boolean) {
    if (embedded) {
      onFilterTraces?.(path, value, negate);
      return;
    }
    const remembered = readTraceListParams();
    const params = new URLSearchParams();
    params.set('project', projectId);
    for (const key of ['range', 'from', 'to']) {
      const v = remembered.get(key);
      if (v) params.set(key, v);
    }
    const attr = addFieldClause(remembered.get('attr') ?? '', path, String(value), negate);
    if (attr) params.set('attr', attr);
    goto(`/dashboard/traces?${params.toString()}`);
  }
</script>

<svelte:head>
  {#if !embedded}
    <title>Trace {shortId} - LogTide</title>
  {/if}
</svelte:head>

<div
  bind:this={rootEl}
  data-testid={embedded ? 'trace-view-embedded' : undefined}
  class={embedded ? 'flex h-full min-h-0 flex-col overflow-y-auto' : `container mx-auto ${$containerPadding} ${$maxWidthClass}`}
>
  {#if !embedded && (loading || !trace || !viewState)}
    <PageHeader
      title="Trace {shortId}"
      breadcrumbs={[{ label: 'Traces', href: listHref }, { label: shortId }]}
    />
  {/if}

  {#if loading}
    <div class="flex items-center justify-center py-12"><Spinner size="lg" /></div>
  {:else if !trace || !viewState}
    {#if embedded && (notFound || !loadError)}
      <EmptyState
        variant="error"
        title="This trace is no longer available"
        description="It may have been removed by retention."
      >
        {#snippet actions()}
          {#if onClose}
            <Button variant="outline" size="sm" onclick={onClose}>Close</Button>
          {/if}
        {/snippet}
      </EmptyState>
    {:else if embedded}
      <EmptyState variant="error" title="Could not load this trace" description={loadError}>
        {#snippet actions()}
          <Button variant="outline" size="sm" onclick={() => load(traceId, projectId)}>Retry</Button>
          {#if onClose}
            <Button variant="outline" size="sm" onclick={onClose}>Close</Button>
          {/if}
        {/snippet}
      </EmptyState>
    {:else}
    <EmptyState
      variant="error"
      title="Trace not found"
      description={loadError
        ? `${loadError}. It may have been removed, or it belongs to another project.`
        : 'It may have been removed, or it belongs to another project.'}
    >
      {#snippet actions()}
        <Button variant="outline" size="sm" href={listHref}>Back to traces</Button>
      {/snippet}
    </EmptyState>
    {/if}
  {:else}
    {@const vs = viewState}
    {#snippet panel(dock: 'right' | 'bottom' | 'sheet')}
      {#if selectedSpan}
        <SpanDetailPanel
          state={vs}
          span={selectedSpan}
          {trace}
          {projectId}
          {errorGroups}
          {dock}
          {ranks}
          onClose={() => vs.select(null)}
          onFilterTraces={embedded && !onFilterTraces ? undefined : filterTraces}
        />
      {/if}
    {/snippet}

    <!-- shrink-0: inside the peek's flex column it would give up height and cut its own end off. -->
    <div class={embedded ? 'shrink-0 overflow-hidden bg-card' : 'overflow-hidden rounded-lg border bg-card'}>
      <TraceHeader state={vs} {trace} {projectId} listHref={embedded ? '' : listHref} {shareLink} {ranks} {embedded} {onCreateAlert} {conversationId} refresh={embedded ? undefined : autoRefresh} refreshBusy={loading} logsHref={traceLogsUrl(trace, projectId)} />

      <!-- With the panel on the right the area reaches the bottom of the window, however few spans the trace has. -->
      <div
        bind:this={areaEl}
        data-testid="trace-area"
        class="flex flex-col lg:flex-row {selectedSpan && vs.dock === 'right' ? 'lg:min-h-[max(480px,var(--area-room))]' : ''}"
        style="--area-room: {areaRoom}px"
      >
        <div class="flex min-w-0 flex-1 flex-col">
          <TraceToolbar state={vs} />
          {#if vs.view !== 'stats'}
            <TraceMinimap state={vs} />
          {/if}

          <!-- Bottom dock with a panel open (desktop): the view takes its content height up to about 45% of the viewport (less on short windows, so the 320px panel stays on screen) and scrolls inside. -->
          <div
            data-testid="trace-view-area"
            class="min-w-0 flex-1 {selectedSpan && !$isMobile && vs.dock === 'bottom' ? '[&>*]:max-h-[max(160px,min(45dvh,calc(100dvh_-_36rem)))] [&>*]:min-h-[120px] [&>*]:overflow-auto' : ''}"
          >
            {#if spans.length === 0}
              <EmptyState variant="no-data" title="No spans found for this trace" />
            {:else if vs.view === 'flame'}
              <TraceFlameGraph state={vs} />
            {:else if vs.view === 'stats'}
              <TraceStatsTab state={vs} />
            {:else}
              <TraceWaterfall state={vs} showMissingParents={!vs.truncated} />
            {/if}
          </div>

          <div
            data-testid="trace-footer"
            class="flex flex-wrap items-center gap-x-3.5 gap-y-1 border-t border-border px-4 py-2 text-[11px] text-muted-foreground"
          >
            {#each hints.filter((h) => !h.waterfallOnly || vs.view === 'waterfall') as hint (hint.text)}
              <span class="inline-flex items-center gap-1">
                {#each hint.keys as key (key)}
                  <kbd class="rounded border border-b-2 border-border bg-muted px-1 font-mono text-[10px]">{key}</kbd>
                {/each}
                {hint.text}
              </span>
            {/each}
            <span class="inline-flex items-center gap-1">
              <kbd class="rounded border border-b-2 border-border bg-muted px-1 font-mono text-[10px]">?</kbd>
              all shortcuts
            </span>
            <span class="ml-auto flex flex-wrap items-center gap-x-3.5 gap-y-1">
              <span><span aria-hidden="true">&#9670;</span> span event</span>
              <span>outlined: critical path</span>
              <span>solid part: self time</span>
            </span>
          </div>
        </div>

        {#if selectedSpan && !$isMobile && vs.dock === 'right'}
          <div
            data-testid="span-dock"
            data-dock="right"
            class="relative h-[60dvh] w-full shrink-0 lg:h-auto lg:w-[var(--dock-width)]"
            style="--dock-width: {clampDockWidth(dockWidth, areaWidth)}px"
          >
            <DockResizer
              width={clampDockWidth(dockWidth, areaWidth)}
              available={areaWidth}
              onResize={(w) => (dockWidth = w)}
              onCommit={() => saveDockWidth(dockWidth)}
            />
            <div class="absolute inset-0">
              {@render panel('right')}
            </div>
          </div>
        {/if}
      </div>

      {#if selectedSpan && !$isMobile && vs.dock === 'bottom'}
        <div data-testid="span-dock" data-dock="bottom" class="h-[320px]">
          {@render panel('bottom')}
        </div>
      {/if}
    </div>

    {#if selectedSpan && $isMobile}
      <Dialog.Root
        open
        onOpenChange={(o) => {
          if (!o) vs.select(null);
        }}
      >
        <Dialog.Content
          data-testid="span-sheet"
          class="inset-0 flex h-dvh max-h-none w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none p-0 data-[state=open]:slide-in-from-left-0 data-[state=open]:slide-in-from-top-0 data-[state=closed]:slide-out-to-left-0 data-[state=closed]:slide-out-to-top-0 sm:rounded-none [&>button]:hidden"
        >
          <Dialog.Title class="sr-only">Span details</Dialog.Title>
          <Dialog.Description class="sr-only">Details of the selected span.</Dialog.Description>
          <div class="min-h-0 flex-1 px-4 py-4">
            {@render panel('sheet')}
          </div>
        </Dialog.Content>
      </Dialog.Root>
    {/if}
  {/if}
</div>
