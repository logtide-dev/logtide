<script lang="ts">
  import RefreshControl from '$lib/components/app/RefreshControl.svelte';
  import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
  import KeyLegend from '$lib/components/app/KeyLegend.svelte';
  import { SelectField } from '$lib/components/ui/select';
  import { onMount, onDestroy, untrack, tick } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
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
    type TraceFilters,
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
  import BellPlus from '@lucide/svelte/icons/bell-plus';
  import Download from '@lucide/svelte/icons/download';
  import Link from '@lucide/svelte/icons/link';
  import Radio from '@lucide/svelte/icons/radio';
  import ListFilter from '@lucide/svelte/icons/list-filter';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import OperationsTab from './OperationsTab.svelte';
  import ServiceMapPanel from './ServiceMapPanel.svelte';
  import FacetRail from './FacetRail.svelte';
  import TraceQueryBar from './TraceQueryBar.svelte';
  import TraceChartsStrip from './TraceChartsStrip.svelte';
  import TraceTable from './TraceTable.svelte';
  import TraceViewsMenu from './TraceViewsMenu.svelte';
  import TracePeekSheet from './TracePeekSheet.svelte';
  import AnalyzeTab from './AnalyzeTab.svelte';
  import ExportTracesDialog from './ExportTracesDialog.svelte';
  import CreateSpanAlertDialog from '$lib/components/alerts/span/CreateSpanAlertDialog.svelte';
  import { announceSpanAlertCreated } from '$lib/components/alerts/span/span-alert-toast';
  import { spanAlertFromTraceList, type CreateAlertSeed } from '$lib/components/alerts/span/span-alert-model';
  import { copyToClipboard } from '$lib/utils/clipboard';
  import { resolveScopeIds } from '$lib/utils/scope-ids';
  import { rowProject, scopeKey, scopeParam } from '$lib/utils/trace-scope';
  import { createAnalyzeData } from './analyze-data.svelte';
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
    type TraceUrlFilters,
  } from '$lib/utils/trace-filters';
  import { createLatest } from '$lib/utils/latest';
  import { compareUrl, traceDetailUrl } from '$lib/utils/trace-links';
  import { resolveTraceProject } from '$lib/utils/trace-resolve';
  import { stateTone } from '$lib/utils/severity';

  const LIVE_LIMIT_KEY = 'logtide_traces_livetail_limit';
  const RAIL_KEY = 'logtide_traces_rail';
  const SHORTCUT_SCOPE = 'traces' as const;
  const TRACE_LIST_SHORTCUT_IDS = [
    'traces:focus',
    'traces:next',
    'traces:prev',
    'traces:arrow-down',
    'traces:arrow-up',
    'traces:peek',
    'traces:open',
    'traces:facets',
    'traces:errors',
    'traces:select',
  ];
  // The embedded trace view of the peek sheet sits over this page; these keys stay off while it is open.
  const PEEK_COLLISION_IDS = ['traces:focus', 'traces:facets', 'traces:errors', 'traces:select'];
  // Live tail: the highlight of a new row plays for 300 ms; the id is dropped a little after, and at most this many are kept.
  const FRESH_MS = 400;
  const FRESH_CAP = 100;
  const LIVE_LIMIT_MAX = 1000;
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

  // The navigation in flight, so a range change can wait for its URL before the loaders look at the page again.
  let lastNavigation: Promise<unknown> = Promise.resolve();

  function navigate(url: URL) {
    const next = pendingRange ? writeScopeToUrl(url, { range: pendingRange }) : url;
    pendingRange = null;
    // A filter replaces the entry of its page, another view is a page to go back from.
    const samePage = next.pathname === page.url.pathname;
    lastNavigation = Promise.resolve(goto(next, { replaceState: samePage, keepFocus: samePage, noScroll: samePage }));
  }

  function setRange(range: TimeRangeValue) {
    pendingRange = range;
    scopeStore.setRange(range);
  }

  // A new range and the filters that go with it are ONE navigation. Until its URL has landed the loaders and the
  // scope effect stand still, so nothing asks for the new range with the old filters (or resets the page from
  // the old URL and drops the drag), and the pending range cannot outlive the navigation.
  let rangeNavigating = $state(false);

  async function applyRange(range: TimeRangeValue, patch: Partial<TraceUrlFilters>) {
    rangeNavigating = true;
    try {
      setRange(range);
      list.patch({ ...patch, page: 1 });
      await lastNavigation;
    } finally {
      pendingRange = null;
      rangeNavigating = false;
    }
  }

  // Bumped by a refresh: a relative range is resolved again, and the Analyze signatures carry it.
  let refreshTick = $state(0);
  // The last bump came from an auto-refresh tick.
  let refreshQuiet = $state(false);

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
  let projects = $state<{ id: string; name: string }[]>([]);
  let projectsLoaded = $state(false);
  let projectsError = $state<string | null>(null);

  // The projects the page reads: the scope bar's selection, or every project of the organization when none is
  // picked. Empty until the projects have loaded.
  const scopeIds = $derived(resolveScopeIds($scopeStore.projectIds, projects));
  const scopeSig = $derived(scopeKey(scopeIds));
  const scopeReady = $derived(scopeIds.length > 0);
  // What the API gets: the id itself for one project (the request is the same as before), the list for several.
  const scopeProjects = $derived(scopeReady ? scopeParam(scopeIds) : null);
  // The one project, when only one is in scope: the fallback for a row that carries no project of its own.
  const projectId = $derived(scopeIds.length === 1 ? scopeIds[0] : null);
  // An alert watches exactly one project: with several in scope the Create alert actions are off. The only
  // project of an organization counts, picked or not.
  const alertProjectId = $derived(projectId);
  let alertOpen = $state(false);
  let alertSeed = $state<CreateAlertSeed | null>(null);
  function openAlert(seed: CreateAlertSeed) {
    alertSeed = seed;
    alertOpen = true;
  }
  const rangeKey = $derived(JSON.stringify($scopeStore.range));
  const mapRange = $derived.by(() => {
    void refreshTick;
    return resolveRange($scopeStore.range);
  });
  const attrCheck = $derived(validateAttr(filters.attr, filters.tab === 'analyze' ? 'span' : 'trace'));
  const chips = $derived(activeFilterChips(filters));
  const filtersActive = $derived(list.filterCount > 0);
  const isTracesTab = $derived(filters.tab === 'traces');
  const isAnalyzeTab = $derived(filters.tab === 'analyze');
  const isOperationsTab = $derived(filters.tab === 'operations');
  // The answers of the Analyze tab live here, so a visit to another tab does not lose them.
  const analyzeData = createAnalyzeData();
  // The stats, histogram and operations endpoints take one service. It comes from the Operations tab scope
  // (`opService`, set by the service map) or, failing that, from a single rail service; with several rail
  // services selected they stay project wide.
  const singleService = $derived(filters.services.length === 1 ? filters.services[0] : undefined);
  const scopeService = $derived((filters.tab === 'operations' ? filters.opService : undefined) ?? singleService);
  const multiService = $derived(filters.services.length > 1 && !filters.opService);
  // The tail takes every filter of the list; what it cannot do is another order, or a filter that is not valid.
  const liveSorted = $derived(filters.sortBy !== 'start_time' || filters.sortOrder !== 'desc');
  const liveBlockedReason = $derived(
    liveSorted
      ? 'Live tail needs the newest first order.'
      : attrCheck.ok
        ? null
        : 'Live tail needs a valid attribute filter.',
  );
  const liveBlocked = $derived(liveBlockedReason !== null);

  // ─── Data ──────────────────────────────────────────────────────────────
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

  let stats = $state<(Omit<TraceStats, 'p95_duration_ms'> & { p95_duration_ms: number | null }) | null>(null);
  /** Whether `stats` is of the filtered list, where the p95 is of trace durations. */
  let statsFiltered = $state(false);
  let statsLoading = $state(false);
  let statsError = $state<string | null>(null);

  let operations = $state<OperationRow[]>([]);
  let operationsLoading = $state(false);
  // False until a first answer: Analyze does not load operations, and "0" would be wrong there.
  let operationsLoaded = $state(false);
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
      projectsError = null;
    } catch (e) {
      console.error('Failed to load projects:', e);
      projects = [];
      projectsError = errorMessage(e, 'Could not load projects');
    } finally {
      projectsLoaded = true;
    }
  }

  // What each request depends on. A change to none of these must not fetch again.
  const listSignature = $derived(`${scopeSig}|${rangeKey}|${list.listKey}|${attrCheck.ok}`);
  const facetsSignature = $derived(`${scopeSig}|${rangeKey}|${list.facetsKey}|${facetsLimit}|${attrCheck.ok}`);
  const volumeSignature = $derived(`${scopeSig}|${rangeKey}|${list.volumeKey}|${attrCheck.ok}`);
  const histogramSignature = $derived(`${scopeSig}|${rangeKey}|${scopeService ?? ''}|${filters.operation ?? ''}`);
  const statsSameSet = $derived(
    !isTracesTab ||
      (filters.services.length === 0 &&
        filters.touches.length === 0 &&
        filters.status !== 'errors' &&
        filters.status !== 'ok' &&
        filters.minDuration === undefined &&
        filters.maxDuration === undefined &&
        !filters.rootOperation &&
        !filters.attr),
  );
  // Under filters of the list the totals are read for exactly its traces.
  const statsSignature = $derived(statsSameSet ? histogramSignature : `filtered|${scopeSig}|${rangeKey}|${list.volumeKey}|${attrCheck.ok}`);
  const operationsSignature = $derived(`${scopeSig}|${rangeKey}|${scopeService ?? ''}`);
  const mapSignature = $derived(`${scopeSig}|${rangeKey}`);

  // An auto-refresh tick is quiet: no loading state, an answer replaces the data and clears the error, a
  // failure keeps both and is thrown on, so the refresh control does not record a refresh. A load already
  // on its way brings the same answer, so the tick leaves it alone.
  async function loadTraces(quiet = false) {
    if (quiet && isLoading) return;
    const pid = scopeProjects;
    const signature = untrack(() => listSignature);
    const isCurrent = listGuard.begin();
    if (!pid) {
      traces = [];
      totalTraces = 0;
      isLoading = false;
      // No project yet is not an empty list: the projects are still loading.
      hasLoadedOnce = projectsLoaded;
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
    if (!quiet) {
      isLoading = true;
      listError = null;
    }
    try {
      const response = await tracesAPI.getTraces(toListQuery(filters, currentRange(), pid));
      if (!isCurrent()) return;
      if (quiet && (liveTail || signature !== listSignature)) return;
      listError = null;
      traces = response.traces;
      totalTraces = response.total;
      listLoadedSig = signature;
      noteServices(response.traces.map(rootServiceOf));
    } catch (e) {
      if (!isCurrent()) return;
      if (quiet) throw e;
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

  async function loadFacets(quiet = false) {
    if (quiet && facetsLoading) return;
    const pid = scopeProjects;
    const isCurrent = facetsGuard.begin();
    if (!pid || !attrCheck.ok) {
      facets = null;
      facetsError = null;
      facetsLoading = false;
      return;
    }
    if (!quiet) {
      facetsLoading = true;
      facetsError = null;
    }
    try {
      const result = await tracesAPI.getTraceFacets(toFacetsQuery(filters, currentRange(), pid, facetsLimit));
      if (isCurrent()) {
        facets = result;
        facetsError = null;
        noteServices(result.services.map((v) => v.value));
      }
    } catch (e) {
      if (isCurrent()) {
        if (quiet) throw e;
        facets = null;
        facetsError = errorMessage(e, 'Failed to load filters');
      }
    } finally {
      if (isCurrent()) facetsLoading = false;
    }
  }

  async function loadVolume(quiet = false) {
    if (quiet && volumeLoading) return;
    const pid = scopeProjects;
    const isCurrent = volumeGuard.begin();
    if (!pid || !attrCheck.ok) {
      volume = [];
      volumeError = null;
      volumeLoading = false;
      return;
    }
    if (!quiet) {
      volumeLoading = true;
      volumeError = null;
    }
    try {
      const result = await tracesAPI.getTraceVolume(toVolumeQuery(filters, currentRange(), pid));
      if (isCurrent()) {
        volume = result;
        volumeError = null;
      }
    } catch (e) {
      if (isCurrent()) {
        if (quiet) throw e;
        volume = [];
        volumeError = errorMessage(e, 'Failed to load volume');
      }
    } finally {
      if (isCurrent()) volumeLoading = false;
    }
  }

  async function loadStats(quiet = false) {
    if (quiet && statsLoading) return;
    const pid = scopeProjects;
    const isCurrent = statsGuard.begin();
    if (!pid) {
      stats = null;
      statsError = null;
      statsLoading = false;
      return;
    }
    if (!quiet) {
      statsLoading = true;
      statsError = null;
    }
    try {
      const range = currentRange();
      const filtered = !statsSameSet;
      // A bad attribute filter is not sent: the query bar says what is wrong.
      const result = filtered
        ? attrCheck.ok
          ? await tracesAPI.getFilteredStats(toVolumeQuery(filters, range, pid))
          : null
        : await tracesAPI.getStats(pid, range.from.toISOString(), range.to.toISOString(), {
            service: scopeService,
            operation: filters.operation,
          });
      if (isCurrent()) {
        statsFiltered = filtered;
        stats = result;
        statsError = null;
      }
    } catch (e) {
      if (isCurrent()) {
        if (quiet) throw e;
        stats = null;
        statsError = errorMessage(e, 'Failed to load stats');
      }
    } finally {
      if (isCurrent()) statsLoading = false;
    }
  }

  // The server returns the busiest operations first; the table sorts only what it got.
  const OPERATIONS_LIMIT = 200;

  async function loadOperations(quiet = false) {
    if (quiet && operationsLoading) return;
    const pid = scopeProjects;
    const isCurrent = operationsGuard.begin();
    if (!pid) {
      operations = [];
      operationsError = null;
      operationsLoading = false;
      return;
    }
    if (!quiet) {
      operationsLoading = true;
      operationsError = null;
    }
    try {
      const range = currentRange();
      const rows = await tracesAPI.getOperations({
        projectId: pid,
        service: scopeService,
        from: range.from.toISOString(),
        to: range.to.toISOString(),
        limit: OPERATIONS_LIMIT,
      });
      if (isCurrent()) {
        operations = rows;
        operationsError = null;
        operationsLoaded = true;
        noteServices(rows.map((o) => o.service));
      }
    } catch (e) {
      if (isCurrent()) {
        if (quiet) throw e;
        operations = [];
        operationsError = errorMessage(e, 'Failed to load operations');
      }
    } finally {
      if (isCurrent()) operationsLoading = false;
    }
  }

  async function loadHistogram(quiet = false) {
    if (quiet && histogramLoading) return;
    const pid = scopeProjects;
    const isCurrent = histogramGuard.begin();
    if (!pid) {
      histogram = null;
      histogramError = null;
      histogramLoading = false;
      return;
    }
    if (!quiet) {
      histogramLoading = true;
      histogramError = null;
    }
    try {
      const range = currentRange();
      const result = await tracesAPI.getLatencyHistogram({
        projectId: pid,
        service: scopeService,
        operation: filters.operation,
        from: range.from.toISOString(),
        to: range.to.toISOString(),
      });
      if (isCurrent()) {
        histogram = result;
        histogramError = null;
      }
    } catch (e) {
      if (isCurrent()) {
        if (quiet) throw e;
        histogram = null;
        histogramError = errorMessage(e, 'Failed to load latency histogram');
      }
    } finally {
      if (isCurrent()) histogramLoading = false;
    }
  }

  async function loadMap(quiet = false) {
    if (quiet && isLoadingMap) return;
    const pid = scopeProjects;
    const isCurrent = mapGuard.begin();
    if (!pid) {
      mapData = null;
      return;
    }
    if (!quiet) {
      isLoadingMap = true;
      mapLoadError = null;
    }
    try {
      const range = currentRange();
      const result = await tracesAPI.getServiceMap(pid, range.from.toISOString(), range.to.toISOString());
      if (isCurrent()) {
        mapData = result;
        mapLoadError = null;
      }
    } catch (e) {
      console.error('Failed to load service map:', e);
      if (isCurrent()) {
        if (quiet) throw e;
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
    const ids = scopeIds;
    untrack(() => {
      for (const id of ids) void serviceColors.ensure(id);
    });
  });

  // Services in the order they were first seen. A live message adds at most its own service, so the
  // colour order does not get rebuilt from every row on every message.
  let knownServices = $state<string[]>([]);
  const knownSet = new Set<string>();
  const rootServiceOf = (t: TraceRecord) => t.root_service_name ?? t.service_name;

  function noteServices(names: Iterable<string>) {
    let added: string[] | null = null;
    for (const name of names) {
      if (knownSet.has(name)) continue;
      knownSet.add(name);
      (added ??= []).push(name);
    }
    if (added) knownServices = [...knownServices, ...added];
  }

  // Another project starts its own order.
  $effect(() => {
    void scopeSig;
    untrack(() => {
      knownSet.clear();
      knownServices = [];
    });
  });

  // One sorted list for the whole scope, so a service keeps its colour whichever projects are in view.
  const scopeServices = $derived([...new Set(scopeIds.flatMap((id) => $serviceColors[id] ?? []))].sort());
  const serviceOrder = $derived(mergeServiceOrder(scopeServices, knownServices));

  // What "Touches service" offers: the services of the spans of the range, the root ones and the rest.
  let touchServices = $state.raw<string[]>([]);
  let touchNote = $state<string | null>(null);
  // Spans are grouped over at most 31 days.
  const TOUCH_RANGE_MS = 31 * 24 * 60 * 60 * 1000;
  const touchGuard = createLatest();
  $effect(() => {
    void `${scopeSig}|${rangeKey}`;
    if (!isTracesTab) return;
    untrack(() => void loadTouchServices());
  });
  async function loadTouchServices() {
    const pid = scopeProjects;
    const isCurrent = touchGuard.begin();
    if (!pid || !due('touch', `${scopeSig}|${rangeKey}`)) return;
    try {
      const range = currentRange();
      const from = new Date(Math.max(range.from.getTime(), range.to.getTime() - TOUCH_RANGE_MS));
      const { groups, totalGroups } = await tracesAPI.aggregateSpans({
        projectId: pid,
        from: from.toISOString(),
        to: range.to.toISOString(),
        groupBy: ['service'],
        limit: 100,
      });
      if (!isCurrent()) return;
      touchServices = groups.flatMap((g) => (g.values[0] ? [g.values[0]] : []));
      touchNote =
        [from > range.from ? 'Services of the last 31 days of the range.' : '', totalGroups > groups.length ? 'Only the busiest are listed.' : '']
          .filter(Boolean)
          .join(' ') || null;
    } catch {
      // The select then offers the services the page already knows.
      if (!isCurrent()) return;
      touchServices = [];
      touchNote = null;
    }
  }

  let listWasLive = false;
  $effect(() => {
    const signature = listSignature;
    // Every view asks only for what it shows; coming back catches up through due().
    if (!isTracesTab || rangeNavigating) return;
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
    if (!isTracesTab || rangeNavigating) return;
    untrack(() => {
      if (due('facets', signature)) loadFacets();
    });
  });

  $effect(() => {
    const signature = volumeSignature;
    if (!isTracesTab || rangeNavigating) return;
    untrack(() => {
      if (due('volume', signature)) loadVolume();
    });
  });

  $effect(() => {
    const signature = histogramSignature;
    if (!isTracesTab || rangeNavigating) return;
    untrack(() => {
      if (due('histogram', signature)) loadHistogram();
    });
  });

  $effect(() => {
    const signature = statsSignature;
    if (!(isTracesTab || isOperationsTab) || rangeNavigating) return;
    untrack(() => {
      if (due('stats', signature)) loadStats();
    });
  });

  $effect(() => {
    const signature = operationsSignature;
    if (!isOperationsTab || rangeNavigating) return;
    untrack(() => {
      if (due('operations', signature)) loadOperations();
    });
  });

  $effect(() => {
    const signature = mapSignature;
    if (filters.tab !== 'map' || rangeNavigating) return;
    untrack(() => {
      if (due('map', signature)) loadMap();
    });
  });

  // A page past the last one (a shared link, rows deleted) goes to the last page once the list settled.
  $effect(() => {
    // On Analyze the page number belongs to the span list.
    if (!isTracesTab || listLoadedSig !== listSignature || !list.pageOutOfRange) return;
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
    const now = { project: scopeSig, range: rangeKey };
    const before = lastScope;
    lastScope = now;
    // The first project resolution (null to a project) is not a user switch.
    if (!before || !before.project) return;
    // A range applied together with its filters (one navigation) already sets page 1.
    if (untrack(() => rangeNavigating)) return;
    untrack(() => {
      if (before.project !== now.project) {
        if (filters.services.length > 0 || filters.touches.length > 0 || filters.opService || filters.operation || filters.rootOperation || filters.attr || filters.peek || filters.spanId || filters.spanStatuses.length > 0) {
          list.patch({
            services: [],
            touches: [],
            opService: undefined,
            operation: undefined,
            rootOperation: undefined,
            attr: undefined,
            peek: undefined,
            spanId: undefined,
            spanStatuses: [],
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
      ...scopeIds,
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
  /** Why the server ended the last tail; null once it is turned on again. */
  let liveStoppedReason = $state<string | null>(null);
  /** The server could not keep this connection supplied: traces may be missing from the tail. */
  let liveBehind = $state(false);
  $effect(() => {
    if (liveTail) liveStoppedReason = null;
  });
  let liveTailLimit = $state(100);
  let liveTailKey = $state<string | null>(null);
  // Rows whose highlight is still playing. One set mutated in place, bounded, and each id leaves it
  // once the animation is over, so a long live tail does not accumulate every id it has seen.
  const freshIds = new SvelteSet<string>();
  const freshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let eventSource: EventSource | null = null;
  let liveSeq = 0;
  // 'retrying' while the stream is down and a new ticket is being requested; the indicator must not claim live.
  let liveStatus = $state<'live' | 'retrying'>('live');
  let liveRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let liveRetryAttempt = 0;
  const LIVE_RETRY_BASE_MS = 1000;
  const LIVE_RETRY_MAX_MS = 30000;

  function scheduleLiveRetry(seq: number, pid: string | string[], query: typeof liveFilters) {
    if (seq !== liveSeq) return;
    liveStatus = 'retrying';
    if (liveRetryTimer) clearTimeout(liveRetryTimer);
    const delay = Math.min(LIVE_RETRY_BASE_MS * 2 ** liveRetryAttempt, LIVE_RETRY_MAX_MS);
    liveRetryAttempt += 1;
    liveRetryTimer = setTimeout(() => {
      liveRetryTimer = null;
      if (seq !== liveSeq) return;
      startLiveTail(pid, query, seq);
    }, delay);
  }

  function dropFresh(id: string) {
    const timer = freshTimers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    freshTimers.delete(id);
    freshIds.delete(id);
  }

  function markFresh(id: string) {
    if (freshIds.size >= FRESH_CAP) {
      const oldest = freshIds.values().next().value;
      if (oldest !== undefined) dropFresh(oldest);
    }
    freshIds.add(id);
    freshTimers.set(id, setTimeout(() => dropFresh(id), FRESH_MS));
  }

  function clearFresh() {
    for (const timer of freshTimers.values()) clearTimeout(timer);
    freshTimers.clear();
    freshIds.clear();
  }

  // The same filters as the list, so the tail and the list agree.
  const liveFilters = $derived.by(() => {
    const f: {
      rootService?: string[];
      touches?: string[];
      operation?: string;
      attr?: string;
      error?: boolean;
      minDurationMs?: number;
      maxDurationMs?: number;
      operationExact?: string;
    } = {};
    if (filters.services.length > 0) f.rootService = filters.services;
    if (filters.touches.length > 0) f.touches = filters.touches;
    if (filters.operation) f.operation = filters.operation;
    if (filters.attr) f.attr = filters.attr;
    if (filters.status === 'errors') f.error = true;
    else if (filters.status === 'ok') f.error = false;
    if (filters.minDuration !== undefined) f.minDurationMs = filters.minDuration;
    if (filters.maxDuration !== undefined) f.maxDurationMs = filters.maxDuration;
    if (filters.rootOperation) f.operationExact = filters.rootOperation;
    return f;
  });

  $effect(() => {
    if (liveTail && liveBlocked) liveTail = false;
  });

  $effect(() => {
    const live = liveTail;
    const pid = scopeProjects;
    const query = liveFilters;
    untrack(() => {
      if (!live || !pid) {
        stopLiveTail();
        liveTailKey = null;
        return;
      }
      const key = JSON.stringify([pid, query]);
      if (key === liveTailKey) return;
      stopLiveTail();
      startLiveTail(pid, query);
      liveTailKey = key;
    });
  });

  async function startLiveTail(pid: string | string[], query: typeof liveFilters, retrySeq?: number) {
    const seq = retrySeq ?? ++liveSeq;
    if (retrySeq === undefined) liveBehind = false;
    try {
      const es = await tracesAPI.createTracesEventSource({ projectId: pid, ...query });
      if (seq !== liveSeq) {
        es.close();
        return;
      }
      es.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          // The server gave up on filters that are too slow: no reconnect, it would only start again.
          if (data.type === 'stopped') {
            liveStoppedReason = String(data.reason);
            liveTail = false;
            es.close();
            return;
          }
          if (data.type === 'skipped') {
            liveBehind = true;
            return;
          }
          if (data.type !== 'trace') return;
          const incoming = data.data as TraceRecord;
          const existing = traces.findIndex((t) => t.trace_id === incoming.trace_id);
          const next =
            existing >= 0
              ? [incoming, ...traces.filter((_, i) => i !== existing)]
              : [incoming, ...traces];
          traces = next.slice(0, liveTailLimit);
          noteServices([rootServiceOf(incoming)]);
          if (existing < 0) {
            totalTraces += 1;
            markFresh(incoming.trace_id);
          }
        } catch (e) {
          console.error('[TracesLiveTail] parse error', e);
        }
      };
      es.onopen = () => {
        if (seq !== liveSeq) return;
        liveRetryAttempt = 0;
        liveStatus = 'live';
      };
      es.onerror = (err) => {
        console.error('[TracesLiveTail] EventSource error:', err);
        // The browser would reconnect with the same one-time ticket and get a 401 forever.
        // Close it and ask for a new ticket after a backoff.
        es.close();
        if (eventSource === es) eventSource = null;
        scheduleLiveRetry(seq, pid, query);
      };
      eventSource = es;
    } catch (e) {
      console.error('[TracesLiveTail] failed to start:', e);
      scheduleLiveRetry(seq, pid, query);
    }
  }

  function stopLiveTail() {
    liveSeq++;
    if (liveRetryTimer) {
      clearTimeout(liveRetryTimer);
      liveRetryTimer = null;
    }
    liveRetryAttempt = 0;
    liveStatus = 'live';
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    clearFresh();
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
  // A trace opens under its own project, not under the selected scope.
  function projectOfTrace(traceId: string): string | null {
    return rowProject(traces.find((t) => t.trace_id === traceId), scopeIds);
  }

  function openTrace(traceId: string) {
    // The peeked trace may have no row any more.
    const project = traceId === peekId ? peekProject : projectOfTrace(traceId);
    if (!project) return;
    rememberTraceListState(page.url);
    goto(traceDetailUrl(traceId, project));
  }

  /**
   * The table calls this for "Open in full page" and for a tap on a phone card. A card is a real
   * link that navigates on its own, so on a phone this only remembers the list state.
   */
  function onTableOpen(traceId: string) {
    if ($isMobile) {
      rememberTraceListState(page.url);
      return;
    }
    openTrace(traceId);
  }

  // A typed trace id has no row: with several projects in scope its project is looked up.
  async function jumpToTrace(traceId: string) {
    if (!scopeReady) return;
    const project = projectId ?? (await resolveTraceProject(traceId, scopeIds));
    if (!project) {
      toastStore.error('No trace with that id in the selected projects');
      return;
    }
    rememberTraceListState(page.url);
    goto(traceDetailUrl(traceId, project));
  }

  function copyTraceId(traceId: string) {
    const write = navigator.clipboard?.writeText(traceId);
    if (!write) return;
    write.then(
      () => toastStore.success('Trace id copied'),
      () => toastStore.error('Could not copy the trace id'),
    );
  }

  // ─── Compare selection ─────────────────────────────────────────────────
  // Rows picked for a comparison, in the order they were picked. The ids are not tied to the rows on
  // screen, so the selection follows a sort or a page change and is dropped with the filters it was made under.
  const selected = new SvelteSet<string>();
  const selectedOrder = $derived([...selected]);
  const canCompare = $derived(selectedOrder.length === 2);

  // The project of each picked row, so a comparison keeps working after a page change.
  const selectedProject = new Map<string, string | null>();

  function toggleSelect(id: string) {
    if (selected.has(id)) {
      selected.delete(id);
      selectedProject.delete(id);
    } else {
      selected.add(id);
      selectedProject.set(id, projectOfTrace(id));
    }
  }

  // A comparison is of two traces of one project.
  const compareProject = $derived.by(() => {
    if (selectedOrder.length !== 2) return null;
    const [a, b] = selectedOrder.map((id) => selectedProject.get(id) ?? null);
    return a && a === b ? a : null;
  });
  const compareMixed = $derived(selectedOrder.length === 2 && compareProject === null);

  let selectionScope: string | null = null;
  $effect(() => {
    const scope = `${scopeSig}|${list.facetsKey}|${filters.pageSize}`;
    const before = selectionScope;
    selectionScope = scope;
    if (before !== null && before !== scope) {
      untrack(() => {
        selected.clear();
        selectedProject.clear();
      });
    }
  });

  function compareSelected() {
    if (!compareProject || !canCompare) return;
    rememberTraceListState(page.url);
    goto(compareUrl(selectedOrder[0], selectedOrder[1], compareProject));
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
    void applyRange({ kind: 'custom', from: range.from.toISOString(), to: range.to.toISOString() }, {});
  }

  function onClearChip(chip: FilterChip) {
    list.patch(chip.clear);
  }

  // The operation rows are span level, so a leftover root service filter (or the map's scope) could leave
  // the list empty for the very row that was clicked: both go, and no service is set in their place.
  function onOpenOperation(row: OperationRow) {
    list.patch({
      operation: row.operation,
      tab: 'traces',
      sortBy: 'duration',
      sortOrder: 'desc',
      opService: undefined,
      services: [],
      touches: [],
    });
  }

  function onExpand(section: 'services' | 'operations', value: boolean) {
    expanded = { ...expanded, [section]: value };
  }

  // The map knows every service of a trace, the list filters on the root service only; a service that is
  // never a root would give an empty list. Its operations are the span level view of it.
  function viewOperationsForService(name: string) {
    list.patch({ tab: 'operations', opService: name, operation: undefined });
  }

  function onPeekFilter(path: string, value: unknown, negate: boolean) {
    const attr = addFieldClause(filters.attr ?? '', path, String(value), negate);
    list.patch({ attr: attr || undefined, peek: undefined });
  }

  function refreshAll(quiet: boolean): Promise<unknown> {
    // The navigation under way loads everything itself.
    if (quiet && rangeNavigating) return Promise.resolve();
    refreshQuiet = quiet;
    refreshTick += 1;
    const pending: Promise<unknown>[] = [];
    // What this view does not show is forgotten: it loads again when its view opens.
    for (const key of Object.keys(requested) as (keyof typeof requested)[]) requested[key] = null;
    if (isTracesTab || isOperationsTab) {
      requested.stats = statsSignature;
      pending.push(loadStats(quiet));
    }
    if (isOperationsTab) {
      requested.operations = operationsSignature;
      pending.push(loadOperations(quiet));
    }
    if (isTracesTab) {
      requested.list = listSignature;
      requested.facets = facetsSignature;
      requested.volume = volumeSignature;
      requested.histogram = histogramSignature;
      pending.push(loadTraces(quiet), loadFacets(quiet), loadVolume(quiet), loadHistogram(quiet));
    }
    if (filters.tab === 'map') {
      requested.map = mapSignature;
      pending.push(loadMap(quiet));
    }
    return Promise.all(pending);
  }

  // One control for every view; the view on screen reloads. Off while the live tail streams.
  const autoRefresh = createAutoRefresh({
    key: 'traces',
    onRefresh: (reason) => refreshAll(reason === 'auto'),
    disabled: () => liveTail,
  });

  let moreOpen = $state(false);

  async function copyListLink() {
    moreOpen = false;
    if (await copyToClipboard(page.url.href)) toastStore.success('Link copied');
    else toastStore.error('Could not copy the link');
  }

  function alertFromList() {
    moreOpen = false;
    if (!alertProjectId) return;
    const seed = spanAlertFromTraceList(filters, alertProjectId);
    const { from, to } = currentRange();
    // The p95 of a filtered list is of trace durations, which is not what the rule measures.
    const p95 = statsSameSet ? (statsLine?.p95 ?? null) : null;
    // The count of the range scaled to the five minutes of the suggested window.
    const perWindow = hasLoadedOnce ? (totalTraces * 5 * 60_000) / Math.max(1, to.getTime() - from.getTime()) : null;
    openAlert({ ...seed, current: seed.config.measure === 'count' ? perWindow : p95 });
  }

  // Frozen when the dialog opens, so a relative range cannot move between two pages of the export.
  let exportOpen = $state(false);
  let exportScope = $state.raw<{ query: TraceFilters & { from: string; to: string }; total: number; projects: { id: string; name: string }[]; filters: string[] } | null>(null);
  function openExport() {
    moreOpen = false;
    if (!scopeProjects) return;
    const range = currentRange();
    exportScope = {
      query: { ...toListQuery(filters, range, scopeProjects), from: range.from.toISOString(), to: range.to.toISOString() },
      total: totalTraces,
      projects: scopeIds.map((id) => ({ id, name: projects.find((p) => p.id === id)?.name ?? id })),
      filters: [...chips.map((c) => c.label), ...attrCheck.chips.map((c) => `Attribute: ${c.text}`)],
    };
    exportOpen = true;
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
    // The first two days of a zone can be 23 or 25 hours apart.
    if (volume[0]?.dayZone) return 86400;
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
  const peekId = $derived(!$isMobile && (isTracesTab || isAnalyzeTab) ? list.peekId : null);
  const peekSpanId = $derived(isAnalyzeTab ? (filters.spanId ?? null) : null);
  // The peeked trace opens under its own project. The last one stays while the sheet slides out.
  let lastPeekProject = '';
  // Known once per peek: a refresh may take the row it came from off the page.
  let peeked: { key: string; project: string } | null = null;
  // A link can open a peek whose row is not on the page: its project is looked up (null: not found).
  let peekLookup = $state.raw<{ id: string; project: string | null } | null>(null);
  const peekLookedUp = $derived(peekId !== null && peekLookup?.id === peekId);
  const peekProject = $derived.by(() => {
    if (!peekId) {
      peeked = null;
      return lastPeekProject;
    }
    const key = `${peekId}|${peekSpanId ?? ''}`;
    if (peeked?.key === key) return peeked.project;
    const own = isAnalyzeTab ? spanProject(peekId, peekSpanId) : projectOfTrace(peekId);
    const found = own ?? projectId ?? (peekLookedUp ? peekLookup?.project : null) ?? '';
    if (found) peeked = { key, project: found };
    return found;
  });
  $effect(() => {
    if (peekProject) lastPeekProject = peekProject;
  });
  let lookingUp: string | null = null;
  $effect(() => {
    const id = peekId;
    if (!id) {
      lookingUp = null;
      peekLookup = null;
      return;
    }
    // The list on its way may bring the row.
    if (peekProject || !scopeReady || (isTracesTab && (!hasLoadedOnce || isLoading))) return;
    if (lookingUp === id) return;
    lookingUp = id;
    void resolveTraceProject(id, scopeIds).then((project) => {
      if (lookingUp === id) peekLookup = { id, project };
    });
  });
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

  // On Analyze the neighbours are the spans of the list on screen, so stepping asks for nothing.
  function stepAnalyzeSpan(delta: 1 | -1) {
    const spans = analyzeData.list.data?.spans ?? [];
    if (spans.length === 0) return;
    const at = spans.findIndex((s) => s.trace_id === filters.peek && s.span_id === filters.spanId);
    const next = at === -1 ? spans[0] : spans[at + delta];
    if (next) list.peekSpan(next.trace_id, next.span_id);
  }

  function stepPeek(delta: 1 | -1) {
    if (isAnalyzeTab) {
      stepAnalyzeSpan(delta);
      return;
    }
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

  // A span of the Analyze list is peeked, not a trace row: the peeked span's row gets the focus back.
  let lastPeekSpan: string | null = null;
  $effect(() => {
    if (filters.spanId) lastPeekSpan = filters.spanId;
  });

  function spanRowElement(spanId: string): HTMLElement | null {
    for (const el of document.querySelectorAll<HTMLElement>('[data-span-row]')) {
      if (el.dataset.spanId === spanId) return el;
    }
    return null;
  }

  function returnFocusTo(traceId: string): HTMLElement | null {
    if (isAnalyzeTab) return lastPeekSpan ? spanRowElement(lastPeekSpan) : null;
    return rowElement(traceId);
  }

  // A span of the Analyze list knows its project; failing that the scope's only one.
  function spanProject(traceId: string, spanId: string | null): string | null {
    const span = analyzeData.list.data?.spans.find((s) => s.trace_id === traceId && (!spanId || s.span_id === spanId));
    return rowProject(span, scopeIds);
  }

  function onAnalyzePeek(traceId: string, spanId: string) {
    if ($isMobile) {
      // The phone has no sheet: the full page opens on the span.
      const project = spanProject(traceId, spanId);
      if (!project) return;
      rememberTraceListState(page.url);
      goto(traceDetailUrl(traceId, project, spanId));
      return;
    }
    list.peekSpan(traceId, spanId);
  }

  function rowElement(id: string): HTMLElement | null {
    for (const el of document.querySelectorAll<HTMLElement>('[data-trace-row]')) {
      if (el.dataset.traceId === id) return el;
    }
    return null;
  }

  // Bring the focused row into view when the keyboard moves it. When the real focus sits on a row
  // (the table's tab stop), it follows, so the next Tab or arrow starts from the row on screen.
  $effect(() => {
    const id = list.focusedId;
    if (!id) return;
    void tick().then(() => {
      const el = rowElement(id);
      if (!el) return;
      el.scrollIntoView?.({ block: 'nearest' });
      const active = document.activeElement;
      if (active && active !== el && active.hasAttribute('data-trace-row')) el.focus({ preventScroll: true });
    });
  });

  // Arrow keys step the rows only while the focus is in the list; elsewhere they scroll or navigate as usual.
  const inRows = (e: KeyboardEvent) => e.target instanceof Element && e.target.closest('[data-trace-row]') !== null;

  // ─── Shortcuts ─────────────────────────────────────────────────────────
  const shortcuts: Shortcut[] = [
    {
      id: 'traces:focus',
      combo: '/',
      label: 'Focus the attribute filter',
      scope: SHORTCUT_SCOPE,
      category: 'search',
      when: () => isTracesTab || isAnalyzeTab,
      shown: () => isTracesTab || isAnalyzeTab,
      action: () => {
        document.getElementById('trace-query-input')?.focus();
      },
    },
    {
      id: 'traces:next',
      combo: 'j',
      label: 'Next trace',
      scope: SHORTCUT_SCOPE,
      category: 'navigation',
      when: () => isTracesTab || (isAnalyzeTab && peekId !== null),
      shown: () => isTracesTab || (isAnalyzeTab && peekId !== null),
      action: () => {
        if (isTracesTab || (isAnalyzeTab && peekId !== null)) moveFocus(1);
      },
    },
    {
      id: 'traces:prev',
      combo: 'k',
      label: 'Previous trace',
      scope: SHORTCUT_SCOPE,
      category: 'navigation',
      when: () => isTracesTab || (isAnalyzeTab && peekId !== null),
      shown: () => isTracesTab || (isAnalyzeTab && peekId !== null),
      action: () => {
        if (isTracesTab || (isAnalyzeTab && peekId !== null)) moveFocus(-1);
      },
    },
    {
      id: 'traces:arrow-down',
      combo: 'arrowdown',
      label: 'Next trace',
      scope: SHORTCUT_SCOPE,
      category: 'navigation',
      when: inRows,
      shown: () => false,
      action: () => {
        if (isTracesTab) moveFocus(1);
      },
    },
    {
      id: 'traces:arrow-up',
      combo: 'arrowup',
      label: 'Previous trace',
      scope: SHORTCUT_SCOPE,
      category: 'navigation',
      when: inRows,
      shown: () => false,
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
      when: () => isTracesTab,
      shown: () => isTracesTab,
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
      when: () => isTracesTab,
      shown: () => isTracesTab,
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
      when: () => isTracesTab,
      shown: () => isTracesTab,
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
      when: () => isTracesTab,
      shown: () => isTracesTab,
      action: () => {
        if (isTracesTab) list.toggleStatus('errors');
      },
    },
    {
      id: 'traces:select',
      combo: 'x',
      label: 'Select the focused trace for a comparison',
      scope: SHORTCUT_SCOPE,
      category: 'actions',
      when: () => isTracesTab,
      shown: () => isTracesTab,
      action: () => {
        const id = list.focusedId;
        if (isTracesTab && id && !$isMobile) toggleSelect(id);
      },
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
      if (Number.isFinite(saved) && saved > 0) liveTailLimit = Math.min(saved, LIVE_LIMIT_MAX);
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

  // The trace count and the error rate come from the facets, which carry the same filters as the list.
  // Spans and p95 come from the stats: of the entry spans of the scope without filters, of the listed
  // traces under them. An answer of the other kind is not shown while the right one loads.
  const facetTotals = $derived.by(() => {
    if (!isTracesTab || !facets) return null;
    // The status facet ignores the status filter itself, so a status filter picks its own count.
    const error = filters.status === 'ok' ? 0 : facets.status.error;
    const ok = filters.status === 'errors' ? 0 : facets.status.ok;
    const total = error + ok;
    return { traces: total, errorRate: total > 0 ? error / total : 0 };
  });
  const statsLine = $derived.by(() => {
    const current = stats && statsFiltered === !statsSameSet ? stats : null;
    const fromStats = current && !(isTracesTab && facetsLoading) ? current : null;
    const traces = facetTotals?.traces ?? fromStats?.total_traces ?? null;
    const errorRate = facetTotals?.errorRate ?? fromStats?.error_rate ?? null;
    const spans = current?.total_spans ?? null;
    const p95 = current?.p95_duration_ms ?? null;
    if (traces === null && errorRate === null && spans === null && p95 === null) return null;
    return { traces, errorRate, spans, p95 };
  });

  const VIEW_TITLES: Record<TraceTab, string> = { traces: 'Traces', operations: 'Operations', map: 'Service map', analyze: 'Analyze' };
  const VIEW_DESCRIPTIONS: Record<TraceTab, string> = {
    traces: 'Search, filter and tail the traces of your projects',
    operations: 'Requests, errors and latency of every operation',
    map: 'Which services call each other, and how healthy they are',
    analyze: 'Group spans by any attribute to find what is slow or failing',
  };
  const viewTitle = $derived(VIEW_TITLES[filters.tab]);
  const countLabel = (n: number, one: string, many: string) => `${fmt(n)} ${n === 1 ? one : many}`;
</script>

<svelte:head>
  <title>{isTracesTab ? 'Traces' : `${viewTitle} - Traces`} - LogTide</title>
</svelte:head>

{#snippet rail()}
  <FacetRail
    {facets}
    loading={facetsLoading}
    error={facetsError}
    selected={{
      services: filters.services,
      touches: filters.touches,
      rootOperation: filters.rootOperation,
      status: filters.status,
      minDuration: filters.minDuration,
      maxDuration: filters.maxDuration,
    }}
    {serviceOrder}
    {touchServices}
    {touchNote}
    {durationPresets}
    {expanded}
    embedded={$isMobile}
    collapsed={!$isMobile && railCollapsed}
    onToggleCollapsed={toggleRail}
    onToggleService={list.toggleService}
    onExcludeService={(value) =>
      list.excludeService(value, (facets?.services ?? []).map((s) => s.value))}
    onTouches={(value) => list.patch({ touches: value ? [value] : [] })}
    onToggleOperation={list.toggleRootOperation}
    onToggleStatus={list.toggleStatus}
    {onDuration}
    {onExpand}
    onRetry={() => loadFacets()}
  />
{/snippet}

{#snippet viewsMenu()}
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
{/snippet}

{#snippet moreMenu()}
  <Popover.Root bind:open={moreOpen}>
    <Popover.Trigger>
      {#snippet child({ props })}
        <Button {...props} variant="outline" size="icon" class="size-9 max-md:h-11 max-md:w-auto max-md:gap-1.5 max-md:px-3" aria-label="More actions" title="More actions">
          <Ellipsis class="size-4" aria-hidden="true" />
          <span class="md:hidden">More</span>
        </Button>
      {/snippet}
    </Popover.Trigger>
    <Popover.Content class="w-48 p-1" align="end">
      <div class="flex flex-col">
        <button type="button" class="flex items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50" onclick={copyListLink}>
          <Link class="size-4 text-muted-foreground" aria-hidden="true" />
          Copy link
        </button>
        {#if $currentOrganization}
          <button type="button" class="flex items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50" disabled={!alertProjectId || !attrCheck.ok} onclick={alertFromList}>
            <BellPlus class="size-4 text-muted-foreground" aria-hidden="true" />
            Create alert
          </button>
        {/if}
        <button type="button" class="flex items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50" disabled={liveTail || isLoading || totalTraces === 0} onclick={openExport}>
          <Download class="size-4 text-muted-foreground" aria-hidden="true" />
          Export
        </button>
      </div>
    </Popover.Content>
  </Popover.Root>
{/snippet}

{#snippet listActions()}
  <div data-testid="traces-toolbar" class="flex flex-wrap items-center gap-2 max-md:w-full">
    <div
      class="flex min-h-9 items-center gap-2 max-md:h-11 max-md:rounded-md max-md:border max-md:bg-background max-md:px-3"
    >
      <Label for="traces-live-tail" class="m-0 flex cursor-pointer items-center gap-1.5 text-sm font-normal">
        <Radio
          class="size-3.5 {liveTail && liveStatus === 'live' ? `${stateTone('ok').text} animate-pulse` : 'text-muted-foreground'}"
          aria-hidden="true"
        />
        Live tail
      </Label>
      <Switch id="traces-live-tail" bind:checked={liveTail} disabled={liveBlocked} aria-describedby={liveBlocked ? 'traces-live-tail-why' : undefined} />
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
    {@render viewsMenu()}
    {@render moreMenu()}
    {#if liveTail && liveBehind}
      <p role="status" class="w-full text-xs text-warning-text md:text-right">This connection is too slow for the live tail: some traces may be missing. Refresh to see them all.</p>
    {/if}
    {#if liveStoppedReason}
      <p role="alert" class="w-full text-xs text-destructive-text md:text-right">{liveStoppedReason}</p>
    {/if}
    {#if liveBlockedReason}
      <p class="w-full text-xs text-muted-foreground md:text-right">
        <span id="traces-live-tail-why">{liveBlockedReason}</span>
        {#if liveSorted}
          <button type="button" class="ml-1 text-primary-text hover:underline max-md:min-h-11" onclick={() => list.patch({ sortBy: 'start_time', sortOrder: 'desc' })}>Sort newest first</button>
        {/if}
      </p>
    {/if}
  </div>
{/snippet}

<!-- The head of a results card: what it holds, as of when, and the numbers behind it. -->
{#snippet resultsHead(count: string | null)}
  <div class="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 text-sm" data-testid="traces-stats">
    {#if count}<span class="font-medium tabular-nums">{count}</span>{/if}
    {#if liveTail}
      {#if liveStatus === 'retrying'}
        <span class="text-muted-foreground" role="status" data-testid="live-tail-retrying">Disconnected, retrying</span>
      {:else}
        <span class="text-muted-foreground">Newest first, up to {fmt(liveTailLimit)} kept</span>
      {/if}
    {/if}
    {#if statsLine}
      <p class="flex flex-wrap items-center gap-x-3 tabular-nums text-muted-foreground">
        {#if statsLine.spans !== null}<span>{fmt(statsLine.spans)} spans</span>{/if}
        {#if statsLine.p95 !== null}
          {#if statsSameSet}
            <span title="Approximate, from latency buckets">p95 {formatDuration(statsLine.p95)}</span>
          {:else}
            <span title="95th percentile of the duration of the listed traces">p95 trace duration {formatDuration(statsLine.p95)}</span>
          {/if}
        {:else if !statsSameSet && statsFiltered && stats && stats.total_traces > 0}
          <span>p95 not available for this many traces</span>
        {/if}
        {#if statsLine.errorRate !== null}<span>{pct(statsLine.errorRate)} errors</span>{/if}
      </p>
    {/if}
    {#if statsError && statsSameSet}
      <p class="flex items-center gap-2 text-xs text-muted-foreground" role="alert">
        <span>Could not load stats: {statsError}</span>
        <Button variant="outline" size="sm" class="h-6 px-2 text-xs" aria-label="Retry stats" onclick={() => loadStats()}>Retry</Button>
      </p>
    {/if}
  </div>
{/snippet}

<div class="container mx-auto {$containerPadding} {$maxWidthClass}">
  <PageHeader title={viewTitle} description={VIEW_DESCRIPTIONS[filters.tab]}>
    {#snippet actions()}
      <ScopeBar mode="multi" {projects} timeDisabled={liveTail} hideZoneOnMobile />
      <RefreshControl
        refresh={autoRefresh}
        busy={isTracesTab
          ? isLoading || facetsLoading
          : isOperationsTab
            ? operationsLoading
            : isAnalyzeTab
              ? analyzeData.heatmap.loading || analyzeData.list.loading
              : false}
        disabled={liveTail}
        disabledReason="Refresh is paused while the live tail runs"
      />
    {/snippet}
  </PageHeader>

  {#if projectsError}
    <EmptyState variant="error" title="Could not load projects" description={projectsError}>
      {#snippet actions()}
        <Button
          variant="outline"
          size="sm"
          onclick={() => {
            projectsError = null;
            projectsLoaded = false;
            void loadProjects();
          }}
        >
          Retry
        </Button>
      {/snippet}
    </EmptyState>
  {:else if traceNotFound}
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

        <div class="mb-4">
          <TraceQueryBar
            attr={filters.attr ?? ''}
            {chips}
            onAttr={(attr) => list.patch({ attr: attr || undefined })}
            {onClearChip}
            onClearAll={list.clearFilters}
            onJumpToTrace={jumpToTrace}
          >
            {#snippet actions()}{@render listActions()}{/snippet}
          </TraceQueryBar>
        </div>

        <div class="mb-4 space-y-2">
            {#if volumeError}
              <div class="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-xs" role="alert">
                <span class="text-muted-foreground">Could not load the volume chart: {volumeError}</span>
                <Button variant="outline" size="sm" class="h-6 px-2 text-xs" aria-label="Retry volume" onclick={() => loadVolume()}>Retry</Button>
              </div>
            {/if}
            {#if histogramError}
              <div class="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-xs" role="alert">
                <span class="text-muted-foreground">Could not load the latency histogram: {histogramError}</span>
                <Button variant="outline" size="sm" class="h-6 px-2 text-xs" aria-label="Retry histogram" onclick={() => loadHistogram()}>Retry</Button>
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
              total={hasLoadedOnce ? totalTraces : null}
              {onBrushTime}
              {onBrushDuration}
            />
            {/if}
        </div>

        <div class="grid items-start gap-4 {$isMobile ? '' : railCollapsed ? 'grid-cols-[2.5rem_minmax(0,1fr)]' : 'lg:grid-cols-[16rem_minmax(0,1fr)]'}">
          {#if !$isMobile}
            {@render rail()}
          {/if}
          <section aria-label="Results" class="min-w-0 rounded-lg border bg-card text-card-foreground max-md:overflow-hidden">
            <div class="flex items-center justify-between gap-2 border-b px-3 py-2">
              {@render resultsHead(hasLoadedOnce ? countLabel(totalTraces, 'trace', 'traces') : null)}
            </div>
            <div class="p-3">
            <KeyLegend
              items={[
                { keys: ['J', 'K'], text: 'move' },
                { keys: ['Enter'], text: 'peek' },
                { keys: ['O'], text: 'open' },
                { keys: ['X'], text: 'select' },
              ]}
            />
            <TraceTable
              {traces}
              projectId={projectId ?? undefined}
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
              selectedIds={selected}
              onToggleSelect={$isMobile ? undefined : toggleSelect}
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
              onRetry={() => loadTraces()}
            />
            </div>
            <!-- Floating, so it takes no room in the list: the rows never move when the first one is picked. The region is always there so a screen reader announces the count politely. -->
            <div role="status" aria-live="polite" class="pointer-events-none fixed inset-x-0 bottom-4 z-40 flex justify-center px-4">
              {#if selectedOrder.length > 0 && !$isMobile}
                <div
                  data-testid="compare-bar"
                  class="pointer-events-auto flex items-center gap-2 rounded-lg border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-lg"
                >
                  <span class="tabular-nums">{fmt(selectedOrder.length)} selected</span>
                  <Button
                    variant="outline"
                    size="sm"
                    class="h-7 px-2 text-xs"
                    disabled={!canCompare || compareMixed}
                    title={compareMixed ? 'Select two traces of the same project' : canCompare ? undefined : 'Select exactly two traces'}
                    onclick={compareSelected}
                  >
                    Compare
                  </Button>
                  <Button variant="ghost" size="sm" class="h-7 px-2 text-xs" onclick={() => selected.clear()}>
                    Clear selection
                  </Button>
                </div>
              {/if}
            </div>
          </section>
        </div>
      {/if}
    {:else if filters.tab === 'operations'}
      {#if scopeReady}
        <section aria-label="Results" class="min-w-0 rounded-lg border bg-card text-card-foreground">
        <div class="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
          {@render resultsHead(operationsLoaded ? countLabel(operations.length, 'operation', 'operations') : null)}
          {@render viewsMenu()}
        </div>
        <div class="p-3">
        {#if multiService}
          <p class="mb-2 text-xs text-muted-foreground" data-testid="operations-all-services">All services: the service filter does not apply here</p>
        {/if}
        {#if filters.opService}
          <div data-testid="operations-scope" class="mb-2 flex items-center gap-2 text-sm text-muted-foreground">
            <span>Operations of <span class="font-mono text-foreground">{filters.opService}</span></span>
            <Button variant="outline" size="sm" class="h-6 px-2 text-xs" onclick={() => list.patch({ opService: undefined })}>
              Show all services
            </Button>
          </div>
        {/if}
        {#if operationsLoaded && operations.length >= OPERATIONS_LIMIT}
          <p class="mb-2 text-xs text-muted-foreground" data-testid="operations-truncated">
            Top {OPERATIONS_LIMIT} operations by request count. Slower but less used operations may not be listed; narrow the time range or pick a service.
          </p>
        {/if}
        <OperationsTab
          rows={operations}
          loading={operationsLoading}
          error={operationsError}
          {serviceOrder}
          onOpen={onOpenOperation}
          onRetry={() => loadOperations()}
          onCreateAlert={$currentOrganization ? openAlert : undefined}
          {alertProjectId}
        />
        </div>
        </section>
      {:else}
        <p class="py-24 text-center text-muted-foreground">No project to view operations for</p>
      {/if}
    {:else if filters.tab === 'analyze'}
      <AnalyzeTab
        projectId={scopeIds}
        range={mapRange}
        {filters}
        {list}
        {serviceOrder}
        data={analyzeData}
        paused={rangeNavigating}
        refreshKey={refreshTick}
        quietRefresh={refreshQuiet}
        onUsePreset={(preset) => applyRange({ kind: 'preset', preset }, {})}
        onApplyRange={(from, to, patch) =>
          applyRange({ kind: 'custom', from: from.toISOString(), to: to.toISOString() }, patch)}
        onPeek={onAnalyzePeek}
        onCreateAlert={$currentOrganization ? openAlert : undefined}
        {alertProjectId}
      />
    {:else if scopeReady}
      <ServiceMapPanel
        projectId={scopeIds}
        data={mapData}
        loading={isLoadingMap}
        error={mapLoadError}
        range={mapRange}
        onRetry={() => loadMap()}
        onViewTraces={viewOperationsForService}
      >
        {#snippet actions()}{@render viewsMenu()}{/snippet}
      </ServiceMapPanel>
    {:else}
      <p class="py-24 text-center text-muted-foreground">No project to view the service map for</p>
    {/if}

    {#if !$isMobile}
      <TracePeekSheet
        traceId={peekProject || peekLookedUp ? peekId : null}
        projectId={peekProject}
        spanId={peekSpanId}
        onClose={() => list.peek(null)}
        onOpenFull={() => {
          if (peekId) openTrace(peekId);
        }}
        onStep={stepPeek}
        onFilterTraces={onPeekFilter}
        returnFocusTo={returnFocusTo}
        onCreateAlert={$currentOrganization ? openAlert : undefined}
      />
    {/if}
  {/if}
</div>

{#if $currentOrganization}
  <CreateSpanAlertDialog
    bind:open={alertOpen}
    organizationId={$currentOrganization.id}
    projectId={alertSeed?.projectId ?? null}
    seed={alertSeed?.config}
    current={alertSeed?.current ?? null}
    notes={alertSeed?.notes ?? []}
    toastOnSave={false}
    onSaved={(rule) => announceSpanAlertCreated(rule, (href) => void goto(href))}
  />
{/if}

{#if exportScope}
  <ExportTracesDialog bind:open={exportOpen} {...exportScope} />
{/if}
