<script lang="ts">
  import { SelectField } from '$lib/components/ui/select';
  import { onMount, onDestroy, untrack, tick } from 'svelte';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { addFieldClause } from '@logtide/shared';
  import { currentOrganization } from '$lib/stores/organization';
  import { authStore } from '$lib/stores/auth';
  import { scopeStore, resolveRange, writeScopeToUrl, type TimeRangeValue } from '$lib/stores/scope';
  import { layoutStore } from '$lib/stores/layout';
  import { shortcutsStore, type Shortcut } from '$lib/stores/shortcuts';
  import { serviceColors, mergeServiceOrder } from '$lib/stores/service-colors';
  import { toastStore } from '$lib/stores/toast';
  import { isMobile } from '$lib/stores/media-query';
  import { ProjectsAPI } from '$lib/api/projects';
  import { savedSearchesAPI, type SavedTraceView } from '$lib/api/saved-searches';
  import {
    tracesAPI,
    type TraceRecord,
    type TraceStats,
    type TraceFacets,
    type TraceVolumeBucket,
    type OperationRow,
    type LatencyHistogram as LatencyHistogramData,
    type EnrichedServiceDependencies,
  } from '$lib/api/traces';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ScopeBar from '$lib/components/app/ScopeBar.svelte';
  import EmptyTraces from '$lib/components/EmptyTraces.svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import Switch from '$lib/components/ui/switch/switch.svelte';
  import * as Popover from '$lib/components/ui/popover';
  import * as Sheet from '$lib/components/ui/sheet';
  import Download from '@lucide/svelte/icons/download';
  import Radio from '@lucide/svelte/icons/radio';
  import ListFilter from '@lucide/svelte/icons/list-filter';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import PanelLeft from '@lucide/svelte/icons/panel-left';
  import OperationsTab from './OperationsTab.svelte';
  import ServiceMapPanel from './ServiceMapPanel.svelte';
  import FacetRail from './FacetRail.svelte';
  import TraceQueryBar from './TraceQueryBar.svelte';
  import TraceChartsStrip from './TraceChartsStrip.svelte';
  import TraceTable from './TraceTable.svelte';
  import TraceViewsMenu from './TraceViewsMenu.svelte';
  import TracePeekSheet from './TracePeekSheet.svelte';
  import { createTraceListState } from './trace-list-state.svelte';
  import { applyViewState, viewStateFromPage } from './trace-view-model';
  import type { DurationPreset } from './facet-model';
  import { histogramPercentile } from './histogram';
  import { validateAttr } from './attr';
  import { formatDuration } from './format';
  import {
    PAGE_SIZE_STORAGE_KEY,
    PAGE_SIZES,
    activeFilterChips,
    rememberTraceListState,
    toFacetsQuery,
    toListQuery,
    toVolumeQuery,
    type FilterChip,
    type PageSize,
    type TraceTab,
  } from '$lib/utils/trace-filters';
  import { createLatest } from '$lib/utils/latest';
  import { traceDetailUrl } from '$lib/utils/trace-links';
  import { resolveTraceProject } from '$lib/utils/trace-resolve';
  import { stateTone } from '$lib/utils/severity';

  const LIVE_LIMIT_KEY = 'logtide_traces_livetail_limit';
  const RAIL_KEY = 'logtide_traces_rail';
  const SHORTCUT_SCOPE = 'traces' as const;
  const TRACE_LIST_SHORTCUT_IDS = [
    'traces:focus',
    'traces:next',
    'traces:prev',
    'traces:peek',
    'traces:open',
    'traces:facets',
    'traces:errors',
    'traces:refresh',
  ];
  // The embedded trace view of the peek sheet sits over this page; these keys stay off while it is open.
  const PEEK_COLLISION_IDS = ['traces:focus', 'traces:facets', 'traces:errors', 'traces:refresh'];
  const FIRST_FACET_PAGE = 20;
  const WIDE_FACET_PAGE = 100;

  const maxWidthClass = layoutStore.maxWidthClass;
  const containerPadding = layoutStore.containerPadding;

  let token = $state<string | null>(null);
  let userId = $state<string | null>(null);
  const unsubAuth = authStore.subscribe((s) => {
    token = s.token;
    userId = s.user?.id ?? null;
  });

  function readStoredPageSize(): number | undefined {
    try {
      const n = Number(localStorage.getItem(PAGE_SIZE_STORAGE_KEY));
      return PAGE_SIZES.some((size) => size === n) ? n : undefined;
    } catch {
      return undefined;
    }
  }

  function readRailCollapsed(): boolean {
    try {
      return localStorage.getItem(RAIL_KEY) === 'collapsed';
    } catch {
      return false;
    }
  }

  // ─── URL and scope state ───────────────────────────────────────────────
  let storedPageSize = $state<number | undefined>(readStoredPageSize());

  // The URL decides the scope (the scope bar reads it back), so a range change travels in the
  // same navigation as the filters it goes with, or the bar would restore the old range.
  let pendingRange: TimeRangeValue | null = null;

  function navigate(url: URL) {
    const next = pendingRange ? writeScopeToUrl(url, { range: pendingRange }) : url;
    pendingRange = null;
    goto(next, { replaceState: true, keepFocus: true, noScroll: true });
  }

  function setRange(range: TimeRangeValue) {
    pendingRange = range;
    scopeStore.setRange(range);
  }

  let traces = $state<TraceRecord[]>([]);
  let totalTraces = $state(0);

  const list = createTraceListState({
    url: () => page.url,
    navigate,
    traces: () => traces,
    total: () => totalTraces,
    storedPageSize: () => storedPageSize,
  });

  const filters = $derived(list.filters);
  const projectId = $derived($scopeStore.projectIds[0] ?? null);
  const rangeKey = $derived(JSON.stringify($scopeStore.range));
  const mapRange = $derived(resolveRange($scopeStore.range));
  const attrCheck = $derived(validateAttr(filters.attr));
  const chips = $derived(activeFilterChips(filters));
  const filtersActive = $derived(list.filterCount > 0);
  const isTracesTab = $derived(filters.tab === 'traces');
  // Stats, histogram and operations take one service; with several selected they cover all of them.
  const multiService = $derived(filters.services.length > 1);
  // The stats, histogram and operations endpoints take one service; with several selected they stay project wide.
  const singleService = $derived(filters.services.length === 1 ? filters.services[0] : undefined);
  const liveBlocked = $derived(
    !!filters.operation ||
      !!filters.rootOperation ||
      !!filters.attr ||
      filters.sortBy !== 'start_time' ||
      filters.sortOrder !== 'desc',
  );

  // ─── Data ──────────────────────────────────────────────────────────────
  let projects = $state<{ id: string; name: string }[]>([]);
  let projectsLoaded = $state(false);

  let isLoading = $state(false);
  let hasLoadedOnce = $state(false);
  let listError = $state<string | null>(null);
  // Signature of the request whose answer `traces` holds, to tell a settled list from a pending one.
  let listLoadedSig = $state<string | null>(null);

  let facets = $state<TraceFacets | null>(null);
  let facetsLoading = $state(false);
  let facetsError = $state<string | null>(null);
  let expanded = $state({ services: false, operations: false });
  const facetsLimit = $derived(expanded.services || expanded.operations ? WIDE_FACET_PAGE : FIRST_FACET_PAGE);

  let volume = $state<TraceVolumeBucket[]>([]);
  let volumeLoading = $state(false);
  let volumeError = $state<string | null>(null);

  let stats = $state<TraceStats | null>(null);
  let statsLoading = $state(false);
  let statsError = $state<string | null>(null);

  let operations = $state<OperationRow[]>([]);
  let operationsLoading = $state(false);
  let operationsError = $state<string | null>(null);

  let histogram = $state<LatencyHistogramData | null>(null);
  let histogramLoading = $state(false);
  let histogramError = $state<string | null>(null);

  let mapData = $state<EnrichedServiceDependencies | null>(null);
  let isLoadingMap = $state(false);
  let mapLoadError = $state<string | null>(null);

  const listGuard = createLatest();
  const facetsGuard = createLatest();
  const volumeGuard = createLatest();
  const statsGuard = createLatest();
  const operationsGuard = createLatest();
  const histogramGuard = createLatest();
  const mapGuard = createLatest();

  // What each loader last asked for. An effect that wakes up for a reason outside a request's
  // inputs (a tab switch, a peek) finds the same signature and does not fetch again.
  const requested: Record<string, string | null> = {};
  function due(name: string, signature: string): boolean {
    if (requested[name] === signature) return false;
    requested[name] = signature;
    return true;
  }

  function errorMessage(e: unknown, fallback: string): string {
    return e instanceof Error && e.message ? e.message : fallback;
  }

  function currentRange() {
    return resolveRange($scopeStore.range);
  }

  async function loadProjects() {
    const org = $currentOrganization;
    if (!org) return;
    const api = new ProjectsAPI(() => token);
    try {
      const [res, availability] = await Promise.all([
        api.getProjects(org.id),
        api.getProjectDataAvailability(org.id).catch(() => null),
      ]);
      const withTraces = availability?.traces;
      const list =
        withTraces && withTraces.length > 0
          ? res.projects.filter((p) => withTraces.includes(p.id))
          : res.projects;
      projects = list.map((p) => ({ id: p.id, name: p.name }));
    } catch (e) {
      console.error('Failed to load projects:', e);
      projects = [];
    } finally {
      projectsLoaded = true;
    }
  }

  // What each request depends on. A change to none of these must not fetch again.
  const listSignature = $derived(`${projectId}|${rangeKey}|${list.listKey}|${attrCheck.ok}`);
  const facetsSignature = $derived(`${projectId}|${rangeKey}|${list.facetsKey}|${facetsLimit}|${attrCheck.ok}`);
  const volumeSignature = $derived(`${projectId}|${rangeKey}|${list.volumeKey}`);
  const histogramSignature = $derived(`${projectId}|${rangeKey}|${singleService ?? ''}|${filters.operation ?? ''}`);
  const statsSignature = $derived(histogramSignature);
  const operationsSignature = $derived(`${projectId}|${rangeKey}|${singleService ?? ''}`);
  const mapSignature = $derived(`${projectId}|${rangeKey}`);

  async function loadTraces() {
    const pid = projectId;
    const signature = untrack(() => listSignature);
    const isCurrent = listGuard.begin();
    if (!pid) {
      traces = [];
      totalTraces = 0;
      isLoading = false;
      hasLoadedOnce = true;
      return;
    }
    if (!attrCheck.ok) {
      // The query bar shows the message; do not send the bad filter.
      traces = [];
      totalTraces = 0;
      listError = null;
      isLoading = false;
      hasLoadedOnce = true;
      listLoadedSig = signature;
      return;
    }
    isLoading = true;
    listError = null;
    try {
      const response = await tracesAPI.getTraces(toListQuery(filters, currentRange(), pid));
      if (!isCurrent()) return;
      traces = response.traces;
      totalTraces = response.total;
      listLoadedSig = signature;
    } catch (e) {
      if (!isCurrent()) return;
      listError = errorMessage(e, 'Failed to load traces');
      traces = [];
      totalTraces = 0;
      listLoadedSig = null;
    } finally {
      if (isCurrent()) {
        isLoading = false;
        hasLoadedOnce = true;
      }
    }
  }

  async function loadFacets() {
    const pid = projectId;
    const isCurrent = facetsGuard.begin();
    if (!pid || !attrCheck.ok) {
      facets = null;
      facetsError = null;
      facetsLoading = false;
      return;
    }
    facetsLoading = true;
    facetsError = null;
    try {
      const result = await tracesAPI.getTraceFacets(toFacetsQuery(filters, currentRange(), pid, facetsLimit));
      if (isCurrent()) facets = result;
    } catch (e) {
      if (isCurrent()) {
        facets = null;
        facetsError = errorMessage(e, 'Failed to load filters');
      }
    } finally {
      if (isCurrent()) facetsLoading = false;
    }
  }

  async function loadVolume() {
    const pid = projectId;
    const isCurrent = volumeGuard.begin();
    if (!pid) {
      volume = [];
      volumeError = null;
      volumeLoading = false;
      return;
    }
    volumeLoading = true;
    volumeError = null;
    try {
      const result = await tracesAPI.getTraceVolume(toVolumeQuery(filters, currentRange(), pid));
      if (isCurrent()) volume = result;
    } catch (e) {
      if (isCurrent()) {
        volume = [];
        volumeError = errorMessage(e, 'Failed to load volume');
      }
    } finally {
      if (isCurrent()) volumeLoading = false;
    }
  }

  async function loadStats() {
    const pid = projectId;
    const isCurrent = statsGuard.begin();
    if (!pid) {
      stats = null;
      statsError = null;
      statsLoading = false;
      return;
    }
    statsLoading = true;
    statsError = null;
    try {
      const range = currentRange();
      const result = await tracesAPI.getStats(pid, range.from.toISOString(), range.to.toISOString(), {
        service: singleService,
        operation: filters.operation,
      });
      if (isCurrent()) stats = result;
    } catch (e) {
      if (isCurrent()) {
        stats = null;
        statsError = errorMessage(e, 'Failed to load stats');
      }
    } finally {
      if (isCurrent()) statsLoading = false;
    }
  }

  async function loadOperations() {
    const pid = projectId;
    const isCurrent = operationsGuard.begin();
    if (!pid) {
      operations = [];
      operationsError = null;
      operationsLoading = false;
      return;
    }
    operationsLoading = true;
    operationsError = null;
    try {
      const range = currentRange();
      const rows = await tracesAPI.getOperations({
        projectId: pid,
        service: singleService,
        from: range.from.toISOString(),
        to: range.to.toISOString(),
      });
      if (isCurrent()) operations = rows;
    } catch (e) {
      if (isCurrent()) {
        operations = [];
        operationsError = errorMessage(e, 'Failed to load operations');
      }
    } finally {
      if (isCurrent()) operationsLoading = false;
    }
  }

  async function loadHistogram() {
    const pid = projectId;
    const isCurrent = histogramGuard.begin();
    if (!pid) {
      histogram = null;
      histogramError = null;
      histogramLoading = false;
      return;
    }
    histogramLoading = true;
    histogramError = null;
    try {
      const range = currentRange();
      const result = await tracesAPI.getLatencyHistogram({
        projectId: pid,
        service: singleService,
        operation: filters.operation,
        from: range.from.toISOString(),
        to: range.to.toISOString(),
      });
      if (isCurrent()) histogram = result;
    } catch (e) {
      if (isCurrent()) {
        histogram = null;
        histogramError = errorMessage(e, 'Failed to load latency histogram');
      }
    } finally {
      if (isCurrent()) histogramLoading = false;
    }
  }

  async function loadMap() {
    const pid = projectId;
    const isCurrent = mapGuard.begin();
    if (!pid) {
      mapData = null;
      return;
    }
    isLoadingMap = true;
    mapLoadError = null;
    try {
      const range = currentRange();
      const result = await tracesAPI.getServiceMap(pid, range.from.toISOString(), range.to.toISOString());
      if (isCurrent()) mapData = result;
    } catch (e) {
      console.error('Failed to load service map:', e);
      if (isCurrent()) {
        mapLoadError = 'Failed to load service map data';
        mapData = null;
      }
    } finally {
      if (isCurrent()) isLoadingMap = false;
    }
  }

  // ─── Reactions ─────────────────────────────────────────────────────────
  $effect(() => {
    if (!$currentOrganization) return;
    void $currentOrganization.id;
    untrack(() => {
      projectsLoaded = false;
      loadProjects();
    });
  });

  // Colors: the project service list first, then services only the traces know.
  $effect(() => {
    const pid = projectId;
    if (pid) untrack(() => void serviceColors.ensure(pid));
  });

  const serviceOrder = $derived(
    mergeServiceOrder(
      projectId ? ($serviceColors[projectId] ?? []) : [],
      [
        ...traces.map((t) => t.root_service_name ?? t.service_name),
        ...(facets?.services ?? []).map((s) => s.value),
        ...operations.map((o) => o.service),
      ].filter((v, i, all) => all.indexOf(v) === i),
    ),
  );

  let listWasLive = false;
  $effect(() => {
    const signature = listSignature;
    if (liveTail) {
      listWasLive = true;
      return;
    }
    untrack(() => {
      // The list did not follow the filters while live; load it again for the current ones.
      if (listWasLive) requested.list = null;
      listWasLive = false;
      if (due('list', signature)) loadTraces();
    });
  });

  $effect(() => {
    const signature = facetsSignature;
    if (!isTracesTab) return;
    untrack(() => {
      if (due('facets', signature)) loadFacets();
    });
  });

  $effect(() => {
    const signature = volumeSignature;
    if (!isTracesTab) return;
    untrack(() => {
      if (due('volume', signature)) loadVolume();
    });
  });

  $effect(() => {
    const signature = histogramSignature;
    if (!isTracesTab) return;
    untrack(() => {
      if (due('histogram', signature)) loadHistogram();
    });
  });

  $effect(() => {
    const signature = statsSignature;
    untrack(() => {
      if (due('stats', signature)) loadStats();
    });
  });

  $effect(() => {
    const signature = operationsSignature;
    untrack(() => {
      if (due('operations', signature)) loadOperations();
    });
  });

  $effect(() => {
    const signature = mapSignature;
    if (filters.tab !== 'map') return;
    untrack(() => {
      if (due('map', signature)) loadMap();
    });
  });

  // A page past the last one (a shared link, rows deleted) goes to the last page once the list settled.
  $effect(() => {
    if (listLoadedSig !== listSignature || !list.pageOutOfRange) return;
    untrack(() => list.patch({ page: Math.max(1, Math.ceil(totalTraces / filters.pageSize)) }));
  });

  // After a J or K at the edge of a page, the neighbour page arrives and its edge row gets the peek.
  $effect(() => {
    void traces;
    const id = list.applyPending();
    if (id) {
      untrack(() => {
        list.focus(id);
        list.peek(id);
      });
    }
  });

  // A changed project invalidates every filter; a changed scope restarts pagination.
  let lastScope: { project: string | null; range: string } | null = null;
  $effect(() => {
    const now = { project: projectId, range: rangeKey };
    const before = lastScope;
    lastScope = now;
    // The first project resolution (null to a project) is not a user switch.
    if (!before || !before.project) return;
    untrack(() => {
      if (before.project !== now.project) {
        if (filters.services.length > 0 || filters.operation || filters.rootOperation || filters.attr || filters.peek) {
          list.patch({
            services: [],
            operation: undefined,
            rootOperation: undefined,
            attr: undefined,
            peek: undefined,
          });
        }
      } else if (filters.page !== 1) {
        list.patch({ page: 1 });
      }
    });
  });

  // ─── B11: old `?traceId=` links ────────────────────────────────────────
  let traceNotFound = $state<string | null>(null);
  let resolvedTraceId: string | null = null;

  $effect(() => {
    const id = page.url.searchParams.get('traceId')?.trim() || null;
    if (!id) {
      traceNotFound = null;
      resolvedTraceId = null;
      return;
    }
    if (!projectsLoaded || id === resolvedTraceId) return;
    resolvedTraceId = id;
    const candidates = [
      page.url.searchParams.get('project'),
      page.url.searchParams.get('projectId'),
      projectId,
      ...projects.map((p) => p.id),
    ].filter((v): v is string => !!v);
    untrack(async () => {
      const found = await resolveTraceProject(id, candidates);
      if (resolvedTraceId !== id) return;
      if (found) {
        traceNotFound = null;
        await goto(traceDetailUrl(id, found), { replaceState: true });
      } else {
        traceNotFound = id;
      }
    });
  });

  // ─── Saved views ───────────────────────────────────────────────────────
  // The id whose state the page already carries (applied from the menu, saved, or loaded from the URL).
  let appliedViewId: string | null = null;
  let viewLoadSeq = 0;

  function applyView(view: SavedTraceView) {
    appliedViewId = view.id;
    const { filters: next, range } = applyViewState(view.state);
    if (range) setRange(range);
    list.patch({ ...next, viewId: view.id });
  }

  async function loadViewFromUrl(id: string, orgId: string) {
    const seq = ++viewLoadSeq;
    try {
      const saved = await savedSearchesAPI.listViews(orgId);
      if (seq !== viewLoadSeq || filters.viewId !== id) return;
      const found = saved.find((v) => v.id === id);
      if (found) applyView(found);
      else dropView();
    } catch (e) {
      console.error('Failed to load the saved view:', e);
    }
  }

  function dropView() {
    appliedViewId = null;
    list.patch({ viewId: undefined, page: filters.page });
  }

  $effect(() => {
    const id = filters.viewId;
    const org = $currentOrganization;
    if (!id || !org || id === appliedViewId) return;
    appliedViewId = id;
    untrack(() => void loadViewFromUrl(id, org.id));
  });

  // Throw away the page changes: load the open view again, or drop an id that no longer exists.
  function discardView() {
    const id = filters.viewId;
    const org = $currentOrganization;
    if (!id || !org) return;
    void loadViewFromUrl(id, org.id);
  }

  // ─── Live tail ─────────────────────────────────────────────────────────
  let liveTail = $state(false);
  let liveTailLimit = $state(100);
  let liveTailKey = $state<string | null>(null);
  let freshIds = $state(new Set<string>());
  let eventSource: EventSource | null = null;
  let liveSeq = 0;

  $effect(() => {
    if (liveTail && liveBlocked) liveTail = false;
  });

  $effect(() => {
    const live = liveTail;
    const pid = projectId;
    const services = filters.services;
    const status = filters.status;
    untrack(() => {
      if (!live || !pid) {
        stopLiveTail();
        liveTailKey = null;
        return;
      }
      const key = JSON.stringify([pid, services, status ?? '']);
      if (key === liveTailKey) return;
      stopLiveTail();
      startLiveTail(pid, services, status);
      liveTailKey = key;
    });
  });

  async function startLiveTail(pid: string, services: string[], status?: 'errors' | 'ok') {
    const seq = ++liveSeq;
    try {
      const es = await tracesAPI.createTracesEventSource({
        projectId: pid,
        service: services.length > 0 ? services : undefined,
        error: status === 'errors' ? true : status === 'ok' ? false : undefined,
      });
      if (seq !== liveSeq) {
        es.close();
        return;
      }
      es.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type !== 'trace') return;
          const incoming = data.data as TraceRecord;
          const existing = traces.findIndex((t) => t.trace_id === incoming.trace_id);
          const next =
            existing >= 0
              ? [incoming, ...traces.filter((_, i) => i !== existing)]
              : [incoming, ...traces];
          traces = next.slice(0, liveTailLimit);
          if (existing < 0) {
            totalTraces += 1;
            freshIds = new Set([...freshIds, incoming.trace_id]);
          }
        } catch (e) {
          console.error('[TracesLiveTail] parse error', e);
        }
      };
      es.onerror = (err) => console.error('[TracesLiveTail] EventSource error:', err);
      eventSource = es;
    } catch (e) {
      console.error('[TracesLiveTail] failed to start:', e);
    }
  }

  function stopLiveTail() {
    liveSeq++;
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    if (freshIds.size > 0) freshIds = new Set();
  }

  function setLiveLimit(value: string) {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n) || n <= 0) return;
    liveTailLimit = n;
    try {
      localStorage.setItem(LIVE_LIMIT_KEY, String(n));
    } catch {
      // storage unavailable
    }
    if (traces.length > n) traces = traces.slice(0, n);
  }

  // ─── Actions ───────────────────────────────────────────────────────────
  function openTrace(traceId: string) {
    if (!projectId) return;
    rememberTraceListState(page.url.search);
    goto(traceDetailUrl(traceId, projectId));
  }

  /**
   * The table calls this for "Open in full page" and for a tap on a phone card. A card is a real
   * link that navigates on its own, so on a phone this only remembers the list state.
   */
  function onTableOpen(traceId: string) {
    if ($isMobile) {
      rememberTraceListState(page.url.search);
      return;
    }
    openTrace(traceId);
  }

  function jumpToTrace(traceId: string) {
    if (!projectId) return;
    rememberTraceListState(page.url.search);
    goto(traceDetailUrl(traceId, projectId));
  }

  function copyTraceId(traceId: string) {
    const write = navigator.clipboard?.writeText(traceId);
    if (!write) return;
    write.then(
      () => toastStore.success('Trace id copied'),
      () => toastStore.error('Could not copy the trace id'),
    );
  }

  function onPageSizeChange(size: PageSize) {
    try {
      localStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(size));
    } catch {
      // The URL still carries the choice.
    }
    storedPageSize = size;
    list.patch({ pageSize: size, page: 1 });
  }

  function onDuration(range: { minMs: number | null; maxMs: number | null }) {
    list.patch({ minDuration: range.minMs ?? undefined, maxDuration: range.maxMs ?? undefined });
  }

  function onBrushDuration(range: { minMs: number; maxMs: number | null } | null) {
    if (!range) {
      list.patch({ minDuration: undefined, maxDuration: undefined });
      return;
    }
    list.patch({
      minDuration: range.minMs > 0 ? range.minMs : undefined,
      maxDuration: range.maxMs ?? undefined,
    });
  }

  function onBrushTime(range: { from: Date; to: Date } | null) {
    if (!range) return;
    setRange({ kind: 'custom', from: range.from.toISOString(), to: range.to.toISOString() });
    list.patch({ page: 1 });
  }

  function onClearChip(chip: FilterChip) {
    list.patch(chip.clear);
  }

  function onOpenOperation(row: OperationRow) {
    list.patch({ operation: row.operation, tab: 'traces', sortBy: 'duration', sortOrder: 'desc' });
  }

  function setTab(tab: TraceTab) {
    list.patch({ tab, page: filters.page });
  }

  function onExpand(section: 'services' | 'operations', value: boolean) {
    expanded = { ...expanded, [section]: value };
  }

  function viewTracesForService(name: string) {
    list.patch({ tab: 'traces', services: [name], operation: undefined });
  }

  function onPeekFilter(path: string, value: unknown, negate: boolean) {
    const attr = addFieldClause(filters.attr ?? '', path, String(value), negate);
    list.patch({ attr: attr || undefined, peek: undefined });
  }

  function refreshAll() {
    requested.list = listSignature;
    requested.stats = statsSignature;
    requested.operations = operationsSignature;
    loadTraces();
    loadStats();
    loadOperations();
    if (isTracesTab) {
      requested.facets = facetsSignature;
      requested.volume = volumeSignature;
      requested.histogram = histogramSignature;
      loadFacets();
      loadVolume();
      loadHistogram();
    }
    if (filters.tab === 'map') {
      requested.map = mapSignature;
      loadMap();
    }
  }

  function download(content: string, type: string, name: string) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function exportJson() {
    if (traces.length === 0) return;
    download(JSON.stringify(traces, null, 2), 'application/json', `traces-${Date.now()}.json`);
  }

  function exportCsv() {
    if (traces.length === 0) return;
    const header = 'start_time,project_id,service,operation,duration_ms,span_count,error,trace_id';
    const rows = traces.map((t) =>
      [
        t.start_time,
        JSON.stringify(projectId ?? ''),
        JSON.stringify(t.root_service_name || t.service_name),
        JSON.stringify(t.root_operation_name || ''),
        t.duration_ms,
        t.span_count,
        t.error,
        t.trace_id,
      ].join(','),
    );
    download([header, ...rows].join('\n'), 'text/csv', `traces-${Date.now()}.csv`);
  }

  // ─── Derived view data ─────────────────────────────────────────────────
  const durationPresets = $derived.by(() => {
    const out: DurationPreset[] = [];
    if (histogram) {
      for (const [id, q] of [['p50', 0.5], ['p95', 0.95], ['p99', 0.99]] as const) {
        const minMs = histogramPercentile(histogram, q);
        if (minMs > 0) out.push({ id, label: `> ${id}`, minMs });
      }
    }
    out.push({ id: '1s', label: '> 1s', minMs: 1000 });
    return out;
  });

  const bucketSeconds = $derived.by(() => {
    if (volume.length >= 2) {
      const step = (new Date(volume[1].time).getTime() - new Date(volume[0].time).getTime()) / 1000;
      if (Number.isFinite(step) && step > 0) return step;
    }
    return 3600;
  });

  const showEmptyTraces = $derived(
    hasLoadedOnce && !isLoading && traces.length === 0 && totalTraces === 0 && !filtersActive && !listError && !liveTail,
  );

  // ─── Peek, focus and the rail ──────────────────────────────────────────
  const peekId = $derived(!$isMobile && isTracesTab ? list.peekId : null);
  let railCollapsed = $state(readRailCollapsed());
  let filtersSheetOpen = $state(false);
  let chartsOpen = $state(false);

  function toggleRail() {
    railCollapsed = !railCollapsed;
    try {
      localStorage.setItem(RAIL_KEY, railCollapsed ? 'collapsed' : 'open');
    } catch {
      // storage unavailable
    }
  }

  function stepPeek(delta: 1 | -1) {
    const result = list.step(delta);
    if (result.kind === 'row') {
      list.focus(result.traceId);
      list.peek(result.traceId);
    } else if (result.kind === 'page') {
      list.patch({ page: result.page });
    }
  }

  function moveFocus(delta: 1 | -1) {
    if (peekId !== null) {
      stepPeek(delta);
      return;
    }
    list.moveFocus(delta);
  }

  // Bring the focused row into view when the keyboard moves it.
  $effect(() => {
    const id = list.focusedId;
    if (!id) return;
    void tick().then(() => {
      for (const el of document.querySelectorAll<HTMLElement>('[data-trace-row]')) {
        if (el.dataset.traceId === id) el.scrollIntoView?.({ block: 'nearest' });
      }
    });
  });

  // ─── Shortcuts ─────────────────────────────────────────────────────────
  const shortcuts: Shortcut[] = [
    {
      id: 'traces:focus',
      combo: '/',
      label: 'Focus the attribute filter',
      scope: SHORTCUT_SCOPE,
      category: 'search',
      action: () => document.getElementById('trace-query-input')?.focus(),
    },
    {
      id: 'traces:next',
      combo: 'j',
      label: 'Next trace',
      scope: SHORTCUT_SCOPE,
      category: 'navigation',
      action: () => {
        if (isTracesTab) moveFocus(1);
      },
    },
    {
      id: 'traces:prev',
      combo: 'k',
      label: 'Previous trace',
      scope: SHORTCUT_SCOPE,
      category: 'navigation',
      action: () => {
        if (isTracesTab) moveFocus(-1);
      },
    },
    {
      id: 'traces:peek',
      combo: 'enter',
      label: 'Peek at the focused trace',
      scope: SHORTCUT_SCOPE,
      category: 'actions',
      action: () => {
        const id = list.focusedId;
        if (isTracesTab && id) list.peek(id);
      },
    },
    {
      id: 'traces:open',
      combo: 'o',
      label: 'Open the trace on its own page',
      scope: SHORTCUT_SCOPE,
      category: 'actions',
      action: () => {
        const id = list.peekId ?? list.focusedId;
        if (isTracesTab && id) openTrace(id);
      },
    },
    {
      id: 'traces:facets',
      combo: 'f',
      label: 'Show or hide the filters',
      scope: SHORTCUT_SCOPE,
      category: 'actions',
      action: () => {
        if (isTracesTab) toggleRail();
      },
    },
    {
      id: 'traces:errors',
      combo: 'e',
      label: 'Show errors only',
      scope: SHORTCUT_SCOPE,
      category: 'actions',
      action: () => {
        if (isTracesTab) list.toggleStatus('errors');
      },
    },
    {
      id: 'traces:refresh',
      combo: 'r',
      label: 'Refresh results',
      scope: SHORTCUT_SCOPE,
      category: 'actions',
      action: () => refreshAll(),
    },
  ];

  // Registering is idempotent (same id replaces), so one effect covers mount and every peek change.
  $effect(() => {
    const peekOpen = peekId !== null;
    untrack(() => {
      shortcutsStore.setScope(SHORTCUT_SCOPE);
      if (peekOpen) shortcutsStore.unregister(PEEK_COLLISION_IDS);
      shortcutsStore.register(shortcuts.filter((s) => !peekOpen || !PEEK_COLLISION_IDS.includes(s.id)));
    });
  });

  onMount(() => {
    try {
      const saved = parseInt(localStorage.getItem(LIVE_LIMIT_KEY) ?? '', 10);
      if (Number.isFinite(saved) && saved > 0) liveTailLimit = saved;
    } catch {
      // storage unavailable
    }
  });

  onDestroy(() => {
    stopLiveTail();
    shortcutsStore.unregister(TRACE_LIST_SHORTCUT_IDS);
    unsubAuth();
  });

  const fmt = (n: number) => n.toLocaleString('en-US');
  const pct = (rate: number) => `${((Number.isFinite(rate) ? rate : 0) * 100).toFixed(1)}%`;

  const tabs = $derived([
    { id: 'traces' as const, label: 'Traces', count: hasLoadedOnce ? totalTraces : null },
    { id: 'operations' as const, label: 'Operations', count: operationsError || (operationsLoading && operations.length === 0) ? null : operations.length },
    { id: 'map' as const, label: 'Map', count: null },
  ]);
</script>

<svelte:head>
  <title>Traces - LogTide</title>
</svelte:head>

{#snippet rail()}
  <FacetRail
    {facets}
    loading={facetsLoading}
    error={facetsError}
    selected={{
      services: filters.services,
      rootOperation: filters.rootOperation,
      status: filters.status,
      minDuration: filters.minDuration,
      maxDuration: filters.maxDuration,
    }}
    {serviceOrder}
    {durationPresets}
    {expanded}
    onToggleService={list.toggleService}
    onExcludeService={(value) =>
      list.excludeService(value, (facets?.services ?? []).map((s) => s.value))}
    onToggleOperation={list.toggleRootOperation}
    onToggleStatus={list.toggleStatus}
    {onDuration}
    {onExpand}
    onRetry={loadFacets}
  />
{/snippet}

<div class="container mx-auto {$containerPadding} {$maxWidthClass}">
  <PageHeader title="Traces" compact>
    {#snippet actions()}
      <ScopeBar mode="single" {projects} timeDisabled={liveTail} hideZoneOnMobile />
      <div
        data-testid="traces-toolbar"
        class="flex w-full flex-wrap items-center gap-2 md:contents"
      >
        {#if $currentOrganization}
          <TraceViewsMenu
            organizationId={$currentOrganization.id}
            currentUserId={userId}
            currentState={viewStateFromPage(filters, $scopeStore.range)}
            openViewId={filters.viewId ?? null}
            onOpen={applyView}
            onSaved={(view) => {
              appliedViewId = view.id;
              list.patch({ viewId: view.id, page: filters.page });
            }}
            onDeleted={(id) => {
              if (id === filters.viewId) dropView();
            }}
            onDiscard={discardView}
          />
        {/if}
        {#if isTracesTab}
          <Popover.Root>
            <Popover.Trigger>
              {#snippet child({ props })}
                <Button
                  {...props}
                  variant="outline"
                  size="sm"
                  class="gap-2 max-md:h-11"
                  disabled={liveTail || traces.length === 0}
                >
                  <Download class="size-4" aria-hidden="true" />
                  <span>Export</span>
                </Button>
              {/snippet}
            </Popover.Trigger>
            <Popover.Content class="w-[180px] max-w-[90vw] p-1.5" align="end">
              <div class="space-y-0.5">
                <button
                  type="button"
                  class="w-full rounded px-2 py-1.5 text-left text-sm hover:bg-accent"
                  onclick={exportJson}
                >
                  Export JSON
                </button>
                <button
                  type="button"
                  class="w-full rounded px-2 py-1.5 text-left text-sm hover:bg-accent"
                  onclick={exportCsv}
                >
                  Export CSV
                </button>
              </div>
            </Popover.Content>
          </Popover.Root>
          <div
            class="flex items-center gap-2 max-md:h-11 max-md:rounded-md max-md:border max-md:bg-background max-md:px-3"
            title={liveBlocked ? 'Live tail ignores operation, attribute and sort settings' : undefined}
          >
            <Label for="traces-live-tail" class="m-0 flex cursor-pointer items-center gap-1.5 text-sm font-normal">
              <Radio
                class="size-3.5 {liveTail ? `${stateTone('ok').text} animate-pulse` : 'text-muted-foreground'}"
                aria-hidden="true"
              />
              Live tail
            </Label>
            <Switch id="traces-live-tail" bind:checked={liveTail} disabled={liveBlocked} />
            {#if liveTail}
              <SelectField
                class="w-auto max-md:ml-auto"
                aria-label="Live tail limit"
                value={String(liveTailLimit)}
                onValueChange={setLiveLimit}
                options={[50, 100, 200, 500, 1000].map((n) => ({ value: String(n), label: fmt(n) }))}
              />
            {/if}
          </div>
        {/if}
      </div>
    {/snippet}
  </PageHeader>

  {#if traceNotFound}
    <EmptyState
      variant="no-results"
      title="No trace with id {traceNotFound} in your projects"
      description="Check the id, or widen the project and time range."
    >
      {#snippet actions()}
        <Button variant="outline" size="sm" onclick={() => navigate(new URL('/dashboard/traces', page.url))}>
          Back to traces
        </Button>
      {/snippet}
    </EmptyState>
  {:else}
    <!-- Tab row and stats -->
    <div class="mb-1.5 flex flex-wrap items-center justify-between gap-x-6 gap-y-1 border-b">
      <div role="tablist" aria-label="Trace views" class="flex">
        {#each tabs as t (t.id)}
          <button
            type="button"
            role="tab"
            aria-selected={filters.tab === t.id}
            class="-mb-px border-b-2 px-3 py-1.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-md:min-h-11 {filters.tab === t.id
              ? 'border-primary text-foreground'
              : 'border-transparent text-muted-foreground hover:text-foreground'}"
            title={t.id === 'operations' && multiService ? 'Operations of all services, the service filter does not apply here' : undefined}
            onclick={() => setTab(t.id)}
          >
            {t.label}{#if t.count !== null}{' '}<span class="font-mono text-xs tabular-nums text-muted-foreground">{fmt(t.count)}</span>{#if t.id === 'operations' && multiService}{' '}<span class="text-[10px] text-muted-foreground">all services</span>{/if}{/if}
          </button>
        {/each}
      </div>
      {#if stats}
        <p data-testid="traces-stats" class="flex flex-wrap items-center gap-x-4 font-mono text-xs tabular-nums text-muted-foreground">
          {#if multiService}
            <span title="Covers all services, the service filter does not apply to these numbers">all services</span>
          {/if}
          <span>{fmt(stats.total_traces)} traces</span>
          <span>{fmt(stats.total_spans)} spans</span>
          <span title="Approximate, from latency buckets">p95 {formatDuration(stats.p95_duration_ms)}</span>
          <span>{pct(stats.error_rate)} errors</span>
        </p>
      {:else if statsError}
        <p class="flex items-center gap-2 text-xs text-muted-foreground" role="alert">
          <span>Could not load stats: {statsError}</span>
          <Button variant="outline" size="sm" class="h-6 px-2 text-xs" aria-label="Retry stats" onclick={loadStats}>Retry</Button>
        </p>
      {/if}
    </div>

    {#if filters.tab === 'traces'}
      {#if showEmptyTraces}
        <EmptyTraces />
      {:else}
        {#if $isMobile}
          <Button
            variant="outline"
            class="mb-2 h-11 w-full justify-start gap-2"
            onclick={() => (filtersSheetOpen = true)}
          >
            <ListFilter class="size-4" aria-hidden="true" />
            <span>Filters</span>
            {#if list.filterCount > 0}
              <span
                data-testid="filters-count"
                class="rounded-full bg-primary px-1.5 text-xs font-medium tabular-nums text-primary-foreground"
                >{list.filterCount}</span
              >
            {/if}
          </Button>
          <Sheet.Root bind:open={filtersSheetOpen}>
            <Sheet.Content side="left" class="w-[280px] max-w-[85vw] gap-0 overflow-y-auto p-0">
              <Sheet.Title class="sr-only">Filters</Sheet.Title>
              <Sheet.Description class="sr-only">Narrow the traces by status, service, operation and duration.</Sheet.Description>
              {@render rail()}
            </Sheet.Content>
          </Sheet.Root>
        {/if}

        <div class="flex items-start gap-3">
          {#if !$isMobile && !railCollapsed}
            {@render rail()}
          {/if}
          <div class="min-w-0 flex-1 space-y-1.5">
            <div class="flex items-start gap-2">
              {#if !$isMobile}
                <Button
                  variant="ghost"
                  size="icon"
                  class="size-8 shrink-0"
                  aria-label={railCollapsed ? 'Show filters' : 'Hide filters'}
                  aria-pressed={!railCollapsed}
                  title="{railCollapsed ? 'Show' : 'Hide'} filters (F)"
                  onclick={toggleRail}
                >
                  <PanelLeft class="size-4" aria-hidden="true" />
                </Button>
              {/if}
              <div class="min-w-0 flex-1">
                <TraceQueryBar
                  attr={filters.attr ?? ''}
                  {chips}
                  onAttr={(attr) => list.patch({ attr: attr || undefined })}
                  {onClearChip}
                  onClearAll={list.clearFilters}
                  onJumpToTrace={jumpToTrace}
                />
              </div>
            </div>

            {#if volumeError}
              <div class="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-xs" role="alert">
                <span class="text-muted-foreground">Could not load the volume chart: {volumeError}</span>
                <Button variant="outline" size="sm" class="h-6 px-2 text-xs" aria-label="Retry volume" onclick={loadVolume}>Retry</Button>
              </div>
            {/if}
            {#if histogramError}
              <div class="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-xs" role="alert">
                <span class="text-muted-foreground">Could not load the latency histogram: {histogramError}</span>
                <Button variant="outline" size="sm" class="h-6 px-2 text-xs" aria-label="Retry histogram" onclick={loadHistogram}>Retry</Button>
              </div>
            {/if}
            {#if $isMobile}
              <Button
                variant="outline"
                class="h-11 w-full justify-between"
                aria-expanded={chartsOpen}
                onclick={() => (chartsOpen = !chartsOpen)}
              >
                <span>Charts</span>
                <ChevronDown class="size-4 transition-transform {chartsOpen ? 'rotate-180' : ''}" aria-hidden="true" />
              </Button>
            {/if}
            {#if !$isMobile || chartsOpen}
            <TraceChartsStrip
              volume={{ buckets: volume, loading: volumeLoading, bucketSeconds }}
              histogram={{ data: histogram, loading: histogramLoading }}
              selection={{ minMs: filters.minDuration ?? null, maxMs: filters.maxDuration ?? null }}
              {onBrushTime}
              {onBrushDuration}
            />
            {/if}

            <TraceTable
              {traces}
              projectId={projectId ?? ''}
              {serviceOrder}
              loading={!hasLoadedOnce || (isLoading && traces.length === 0)}
              error={listError}
              total={totalTraces}
              page={filters.page}
              pageSize={filters.pageSize}
              sortBy={filters.sortBy}
              sortOrder={filters.sortOrder}
              focusedId={list.focusedId}
              {peekId}
              {freshIds}
              {filtersActive}
              onSort={(sortBy, sortOrder) => list.patch({ sortBy, sortOrder })}
              onPageChange={(p) => list.patch({ page: p })}
              {onPageSizeChange}
              onFocus={list.focus}
              onPeek={(id) => {
                list.focus(id);
                list.peek(id);
              }}
              onOpen={onTableOpen}
              onCopyId={copyTraceId}
              onClearFilters={list.clearFilters}
              onRetry={loadTraces}
            />
          </div>
        </div>
      {/if}
    {:else if filters.tab === 'operations'}
      {#if projectId}
        <OperationsTab
          rows={operations}
          loading={operationsLoading}
          error={operationsError}
          {serviceOrder}
          onOpen={onOpenOperation}
          onRetry={loadOperations}
        />
      {:else}
        <p class="py-24 text-center text-muted-foreground">Select a project to view its operations</p>
      {/if}
    {:else if projectId}
      <ServiceMapPanel
        {projectId}
        data={mapData}
        loading={isLoadingMap}
        error={mapLoadError}
        range={mapRange}
        onRetry={loadMap}
        onViewTraces={viewTracesForService}
      />
    {:else}
      <p class="py-24 text-center text-muted-foreground">Select a project to view the service map</p>
    {/if}

    {#if !$isMobile}
      <TracePeekSheet
        traceId={peekId}
        projectId={projectId ?? ''}
        onClose={() => list.peek(null)}
        onOpenFull={() => {
          if (peekId) openTrace(peekId);
        }}
        onStep={stepPeek}
        onFilterTraces={onPeekFilter}
      />
      {#if isTracesTab}
        <p
          data-testid="traces-hints"
          class="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground"
        >
          {#each [['/', 'search'], ['J', 'next'], ['K', 'previous'], ['Enter', 'peek'], ['O', 'open'], ['F', 'filters'], ['E', 'errors'], ['R', 'refresh']] as [key, text] (key)}
            <span class="inline-flex items-center gap-1">
              <kbd class="rounded border border-b-2 border-border bg-muted px-1 font-mono text-[10px]">{key}</kbd>
              {text}
            </span>
          {/each}
        </p>
      {/if}
    {/if}
  {/if}
</div>
