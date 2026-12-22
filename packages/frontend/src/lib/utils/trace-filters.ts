import type { SpanAggregateParams, SpanFilters, SpanListFilters, TraceFilters } from '$lib/api/traces';
import {
  DEFAULT_MEASURE,
  DEFAULT_VIZ,
  MAX_GROUP_BY,
  MEASURES,
  groupByParam,
  isMeasureId,
  isVizId,
  parseGroupBy,
  type MeasureId,
  type VizId,
} from '$lib/components/traces/analyze-model';

// Traces list state that lives in the URL, next to the shared scope params
// (`project`, `range` or `from`+`to`) which are owned by the scope store and
// never touched here.

export type TraceTab = 'traces' | 'operations' | 'map' | 'analyze';
export const PAGE_SIZES = [50, 100, 200] as const;
export type PageSize = (typeof PAGE_SIZES)[number];
export const DEFAULT_PAGE_SIZE: PageSize = 50;
/**
 * Remembered page size. `size=50` is dropped from the URL, so a caller that changes the size
 * must write this key together with the URL, or a stored 100 would win on the next parse.
 */
export const PAGE_SIZE_STORAGE_KEY = 'logtide_traces_page_size';

export interface TraceUrlFilters {
  /** Repeated `service` params, matched against the root service of the trace. */
  services: string[];
  /** Repeated `touches` params: services a trace passes through, whatever its root. */
  touches: string[];
  /** Exact span operation filter, used by the Operations tab. */
  operation?: string;
  /**
   * Service of the Operations tab, set by the service map. It scopes stats, the latency histogram
   * and the operations only; the list, facets and volume never read it.
   */
  opService?: string;
  /** URL `rootOperation`, API `operationExact`. */
  rootOperation?: string;
  status?: 'errors' | 'ok';
  /** Milliseconds. */
  minDuration?: number;
  maxDuration?: number;
  /** Whitespace separated field clauses, see the log query grammar. */
  attr?: string;
  sortBy: 'start_time' | 'duration';
  sortOrder: 'asc' | 'desc';
  page: number;
  tab: TraceTab;
  /** Trace id shown in the peek sheet. */
  peek?: string;
  /** Saved view id, URL `view`. */
  viewId?: string;
  pageSize: PageSize;
  /** Analyze tab: repeated `gb`, encoded dimensions verbatim (`service`, `attr:http.route`), at most two. */
  groupBy: string[];
  /** URL `measure`, `count` is omitted. */
  measure: MeasureId;
  /** URL `viz`, `series` is omitted. */
  viz: VizId;
  /** Span kinds, repeated `kind`. */
  kinds: string[];
  /** Span selected in the span list, URL `span`. */
  spanId?: string;
  /** Span list below the Analyze chart is open, URL `spans=1`. */
  spansOpen: boolean;
  /** Analyze only: exact span statuses, repeated `spanStatus`. They replace `status` in the span queries. */
  spanStatuses: SpanStatus[];
}

export type SpanStatus = 'OK' | 'ERROR' | 'UNSET';
const SPAN_STATUS_VALUES: readonly string[] = ['OK', 'ERROR', 'UNSET'];

export const DEFAULT_TRACE_SORT_BY: TraceUrlFilters['sortBy'] = 'start_time';
export const DEFAULT_TRACE_SORT_ORDER: TraceUrlFilters['sortOrder'] = 'desc';

const DEFAULT_TAB: TraceTab = 'traces';
/** Every view of the explorer is a page of its own. */
export const TRACE_VIEW_PATHS: Record<TraceTab, string> = {
  traces: '/dashboard/traces',
  operations: '/dashboard/traces/operations',
  map: '/dashboard/traces/service-map',
  analyze: '/dashboard/traces/analyze',
};
const LIST_STATE_KEY = 'logtide_traces_list_state';

/** The explorer view of a path, null for any other page (a trace, the compare page, conversations). */
export function traceViewOfPath(pathname: string): TraceTab | null {
  const path = pathname.replace(/\/+$/, '');
  return (Object.keys(TRACE_VIEW_PATHS) as TraceTab[]).find((tab) => TRACE_VIEW_PATHS[tab] === path) ?? null;
}

/** The view named by the query of a link from before 1.9.2: `tab`, or the even older `view=map`. */
function legacyTab(p: URLSearchParams): TraceTab {
  const tab = p.get('tab');
  if (tab === 'operations' || tab === 'map' || tab === 'analyze') return tab;
  return tab === null && p.get('view')?.trim() === 'map' ? 'map' : DEFAULT_TAB;
}

/** Where a link with the view in its query lives now, null when the URL names no view there. */
export function legacyTraceViewUrl(url: URL): URL | null {
  const p = url.searchParams;
  if (!p.has('tab') && !isLegacyView(p.get('view'))) return null;
  return writeTraceFilters(url, { tab: legacyTab(p) });
}

function text(raw: string | null): string | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

function duration(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function asPageSize(n: number | undefined): PageSize | undefined {
  return PAGE_SIZES.find((size) => size === n);
}

/** Verbatim values, no trimming (an attribute key may carry spaces), empty values and duplicates dropped, at most two. */
function cleanGroupBy(values: string[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    if (v !== '' && !out.includes(v)) out.push(v);
    if (out.length === MAX_GROUP_BY) break;
  }
  return out;
}

function cleanServices(values: string[]): string[] {
  const out: string[] = [];
  for (const raw of values) {
    const v = raw.trim();
    if (v !== '' && !out.includes(v)) out.push(v);
  }
  return out;
}

/**
 * `storedPageSize` is the remembered size and applies only when the URL has no `size`;
 * an invalid URL size gives the default.
 */
export function parseTraceFilters(url: URL, storedPageSize?: number): TraceUrlFilters {
  const p = url.searchParams;

  const status = p.get('status');
  const sortBy = p.get('sortBy');
  const sortOrder = p.get('sortOrder');
  const viewRaw = text(p.get('view'));
  const pageRaw = Number(p.get('page'));
  const sizeRaw = p.get('size');

  const pathTab = traceViewOfPath(url.pathname) ?? DEFAULT_TAB;
  const tab = pathTab === DEFAULT_TAB ? legacyTab(p) : pathTab;

  const pageSize =
    sizeRaw !== null
      ? (asPageSize(Number(sizeRaw)) ?? DEFAULT_PAGE_SIZE)
      : (asPageSize(storedPageSize) ?? DEFAULT_PAGE_SIZE);

  const services = cleanServices(p.getAll('service'));

  const filters: TraceUrlFilters = {
    services,
    touches: cleanServices(p.getAll('touches')),
    sortBy: sortBy === 'duration' ? 'duration' : DEFAULT_TRACE_SORT_BY,
    sortOrder: sortOrder === 'asc' ? 'asc' : DEFAULT_TRACE_SORT_ORDER,
    page: Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1,
    tab,
    pageSize,
    groupBy: cleanGroupBy(p.getAll('gb')),
    measure: isMeasureId(p.get('measure')) ? (p.get('measure') as MeasureId) : DEFAULT_MEASURE,
    viz: isVizId(p.get('viz')) ? (p.get('viz') as VizId) : DEFAULT_VIZ,
    kinds: cleanServices(p.getAll('kind')),
    spansOpen: p.get('spans') === '1',
    spanStatuses: [...new Set(p.getAll('spanStatus').filter((v) => SPAN_STATUS_VALUES.includes(v)))] as SpanStatus[],
  };

  const spanId = text(p.get('span'));
  if (spanId !== undefined) filters.spanId = spanId;
  const operation = text(p.get('operation'));
  if (operation !== undefined) filters.operation = operation;
  const rootOperation = text(p.get('rootOperation'));
  if (rootOperation !== undefined) filters.rootOperation = rootOperation;
  const opService = text(p.get('opService'));
  if (opService !== undefined) filters.opService = opService;
  if (status === 'errors' || status === 'ok') filters.status = status;
  const minDuration = duration(p.get('minDuration'));
  if (minDuration !== undefined) filters.minDuration = minDuration;
  const maxDuration = duration(p.get('maxDuration'));
  if (maxDuration !== undefined) filters.maxDuration = maxDuration;
  const attr = text(p.get('attr'));
  if (attr !== undefined) filters.attr = attr;
  const peek = text(p.get('peek'));
  if (peek !== undefined) filters.peek = peek;
  if (viewRaw !== undefined && viewRaw !== 'map' && viewRaw !== 'list') filters.viewId = viewRaw;

  return filters;
}

function setOrDelete(p: URLSearchParams, key: string, value: string | number | undefined | null) {
  if (value === undefined || value === null || value === '') p.delete(key);
  else p.set(key, String(value));
}

const isLegacyView = (value: string | null) => value === 'map' || value === 'list';

/**
 * The URL of another view of the traces page (the entries under Traces in the sidebar) with the filters kept.
 * The scope of Operations belongs to that view only, an exact span status to Analyze only, and the page number
 * of the traces list is not the one of the span list.
 */
export function traceViewUrl(url: URL, tab: TraceTab): URL {
  const current = parseTraceFilters(url);
  const samePaging = (tab === 'analyze') === (current.tab === 'analyze');
  return writeTraceFilters(url, {
    tab,
    page: samePaging ? current.page : 1,
    peek: undefined,
    spanId: undefined,
    ...(tab === 'operations' ? {} : { opService: undefined }),
    ...(tab === 'analyze' ? {} : { spanStatuses: [] }),
  });
}

/**
 * Writes only the keys present in `filters`; defaults and empty values are
 * removed so shared links stay short. Scope params are left alone. `tab` is the path.
 */
export function writeTraceFilters(url: URL, filters: Partial<TraceUrlFilters>): URL {
  const next = new URL(url.href);
  const p = next.searchParams;

  if ('services' in filters) {
    p.delete('service');
    for (const v of cleanServices(filters.services ?? [])) p.append('service', v);
  }
  if ('touches' in filters) {
    p.delete('touches');
    for (const v of cleanServices(filters.touches ?? [])) p.append('touches', v);
  }
  if ('operation' in filters) setOrDelete(p, 'operation', filters.operation);
  if ('rootOperation' in filters) setOrDelete(p, 'rootOperation', filters.rootOperation);
  if ('opService' in filters) setOrDelete(p, 'opService', filters.opService);
  if ('status' in filters) setOrDelete(p, 'status', filters.status);
  if ('minDuration' in filters) setOrDelete(p, 'minDuration', filters.minDuration);
  if ('maxDuration' in filters) setOrDelete(p, 'maxDuration', filters.maxDuration);
  if ('attr' in filters) setOrDelete(p, 'attr', filters.attr?.trim());
  if ('sortBy' in filters) {
    setOrDelete(p, 'sortBy', filters.sortBy === DEFAULT_TRACE_SORT_BY ? undefined : filters.sortBy);
  }
  if ('sortOrder' in filters) {
    setOrDelete(p, 'sortOrder', filters.sortOrder === DEFAULT_TRACE_SORT_ORDER ? undefined : filters.sortOrder);
  }
  if ('page' in filters) {
    setOrDelete(p, 'page', filters.page && filters.page > 1 ? filters.page : undefined);
  }
  if ('pageSize' in filters) {
    setOrDelete(p, 'size', filters.pageSize === DEFAULT_PAGE_SIZE ? undefined : filters.pageSize);
  }
  if ('peek' in filters) setOrDelete(p, 'peek', filters.peek);
  if ('groupBy' in filters) {
    p.delete('gb');
    for (const v of cleanGroupBy(filters.groupBy ?? [])) p.append('gb', v);
  }
  if ('measure' in filters) setOrDelete(p, 'measure', filters.measure === DEFAULT_MEASURE ? undefined : filters.measure);
  if ('viz' in filters) setOrDelete(p, 'viz', filters.viz === DEFAULT_VIZ ? undefined : filters.viz);
  if ('kinds' in filters) {
    p.delete('kind');
    for (const v of cleanServices(filters.kinds ?? [])) p.append('kind', v);
  }
  if ('spanId' in filters) setOrDelete(p, 'span', filters.spanId);
  if ('spansOpen' in filters) setOrDelete(p, 'spans', filters.spansOpen ? 1 : undefined);
  if ('spanStatuses' in filters) {
    p.delete('spanStatus');
    for (const v of new Set(filters.spanStatuses ?? [])) if (SPAN_STATUS_VALUES.includes(v)) p.append('spanStatus', v);
  }

  if ('viewId' in filters) {
    // Clearing a view id must not drop a legacy view=map.
    if (filters.viewId) p.set('view', filters.viewId);
    else if (!isLegacyView(p.get('view'))) p.delete('view');
  }

  if ('tab' in filters) {
    next.pathname = TRACE_VIEW_PATHS[filters.tab ?? DEFAULT_TAB];
    p.delete('tab');
    if (isLegacyView(p.get('view'))) p.delete('view');
  }

  return next;
}

function rootServiceOf(filters: TraceUrlFilters): string[] | undefined {
  return filters.services.length > 0 ? filters.services : undefined;
}

/** Maps URL state and the resolved range onto the API list query. */
export function toListQuery(
  filters: TraceUrlFilters,
  range: { from: Date; to: Date },
  projectId: string | string[]
): TraceFilters {
  const limit = filters.pageSize;
  const query: TraceFilters = {
    projectId,
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    limit,
    offset: (Math.max(1, filters.page) - 1) * limit,
    sortBy: filters.sortBy,
    sortOrder: filters.sortOrder,
  };
  const services = rootServiceOf(filters);
  if (services) query.rootService = services;
  if (filters.touches.length > 0) query.touches = filters.touches;
  if (filters.operation) query.operation = filters.operation;
  if (filters.rootOperation) query.operationExact = filters.rootOperation;
  if (filters.status === 'errors') query.error = true;
  else if (filters.status === 'ok') query.error = false;
  if (filters.minDuration !== undefined) query.minDurationMs = filters.minDuration;
  if (filters.maxDuration !== undefined) query.maxDurationMs = filters.maxDuration;
  if (filters.attr) query.attr = filters.attr;
  return query;
}

/** Same filters as the list, without sort or paging: the volume chart counts the traces of the list. */
export function toVolumeQuery(
  filters: TraceUrlFilters,
  range: { from: Date; to: Date },
  projectId: string | string[]
): Omit<TraceFilters, 'sortBy' | 'sortOrder' | 'limit' | 'offset' | 'from' | 'to'> & { from: string; to: string } {
  const { sortBy: _sortBy, sortOrder: _sortOrder, offset: _offset, limit: _limit, ...rest } = toListQuery(
    filters,
    range,
    projectId
  );
  return { ...rest, from: range.from.toISOString(), to: range.to.toISOString() };
}

/** Same filters as the list, without sort or paging. */
export function toFacetsQuery(
  filters: TraceUrlFilters,
  range: { from: Date; to: Date },
  projectId: string | string[],
  limit: number
): Omit<TraceFilters, 'sortBy' | 'sortOrder' | 'limit' | 'offset'> & { limit: number } {
  return { ...toVolumeQuery(filters, range, projectId), limit };
}

const SPAN_LIST_PAGE_SIZE = 50;
const SERIES_GROUP_LIMIT = 8;
const TABLE_GROUP_LIMIT = 20;

/** Span level filters of the Analyze tab. Root service and root operation belong to the trace list and are not read. */
export function toSpanQuery(
  filters: TraceUrlFilters,
  range: { from: Date; to: Date },
  projectId: string | string[]
): SpanFilters {
  const query: SpanFilters = {
    projectId,
    from: range.from.toISOString(),
    to: range.to.toISOString(),
  };
  if (filters.services.length > 0) query.service = filters.services;
  if (filters.operation) query.operation = filters.operation;
  if (filters.kinds.length > 0) query.kind = filters.kinds;
  // An exact span status (a clicked status group) wins over the coarse errors / ok filter.
  if (filters.spanStatuses.length > 0) query.status = [...filters.spanStatuses];
  else if (filters.status === 'errors') query.status = ['ERROR'];
  else if (filters.status === 'ok') query.status = ['OK', 'UNSET'];
  if (filters.attr) query.attr = filters.attr;
  if (filters.minDuration !== undefined) query.minDurationMs = filters.minDuration;
  if (filters.maxDuration !== undefined) query.maxDurationMs = filters.maxDuration;
  return query;
}

export function toAggregateQuery(
  filters: TraceUrlFilters,
  range: { from: Date; to: Date },
  projectId: string | string[],
  series: boolean
): SpanAggregateParams {
  const query: SpanAggregateParams = {
    ...toSpanQuery(filters, range, projectId),
    orderBy: MEASURES.find((m) => m.id === filters.measure)?.orderBy ?? 'count',
    limit: series ? SERIES_GROUP_LIMIT : TABLE_GROUP_LIMIT,
  };
  const dims = parseGroupBy(filters.groupBy);
  if (dims.length > 0) query.groupBy = dims.map(groupByParam);
  if (series) query.series = true;
  return query;
}

export function toHeatmapQuery(
  filters: TraceUrlFilters,
  range: { from: Date; to: Date },
  projectId: string | string[]
): SpanFilters {
  return toSpanQuery(filters, range, projectId);
}

/** `page` is 1 based. */
export function toSpanListQuery(
  filters: TraceUrlFilters,
  range: { from: Date; to: Date },
  projectId: string | string[],
  page: number
): SpanListFilters {
  return {
    ...toSpanQuery(filters, range, projectId),
    sortBy: filters.sortBy,
    sortOrder: filters.sortOrder,
    limit: SPAN_LIST_PAGE_SIZE,
    offset: (Math.max(1, page) - 1) * SPAN_LIST_PAGE_SIZE,
  };
}

export interface FilterChip {
  id: string;
  label: string;
  clear: Partial<TraceUrlFilters>;
}

const ms = (n: number) => `${n.toLocaleString('en-US')} ms`;

/** One chip per active filter. Attribute clauses are not chips here, the query bar owns them. */
export function activeFilterChips(filters: TraceUrlFilters): FilterChip[] {
  const chips: FilterChip[] = [];
  for (const value of filters.services) {
    chips.push({
      id: `service:${value}`,
      label: `Service: ${value}`,
      clear: { services: filters.services.filter((v) => v !== value) },
    });
  }
  for (const value of filters.touches) {
    chips.push({
      id: `touches:${value}`,
      label: `Touches service: ${value}`,
      clear: { touches: filters.touches.filter((v) => v !== value) },
    });
  }
  if (filters.rootOperation) {
    chips.push({
      id: 'rootOperation',
      label: `Root operation: ${filters.rootOperation}`,
      clear: { rootOperation: undefined },
    });
  }
  if (filters.operation) {
    chips.push({ id: 'operation', label: `Operation: ${filters.operation}`, clear: { operation: undefined } });
  }
  if (filters.status) {
    chips.push({
      id: 'status',
      label: filters.status === 'errors' ? 'Errors only' : 'OK only',
      clear: { status: undefined },
    });
  }
  const { minDuration, maxDuration } = filters;
  if (minDuration !== undefined || maxDuration !== undefined) {
    const label =
      minDuration !== undefined && maxDuration !== undefined
        ? `${ms(minDuration)} to ${ms(maxDuration)}`
        : minDuration !== undefined
          ? `over ${ms(minDuration)}`
          : `under ${ms(maxDuration as number)}`;
    chips.push({ id: 'duration', label: `Duration: ${label}`, clear: { minDuration: undefined, maxDuration: undefined } });
  }
  return chips;
}

/** Remembers the page and its query string (without `peek`) so "Back to traces" can restore it. */
export function rememberTraceListState(url: URL): void {
  try {
    const params = new URLSearchParams(url.search);
    params.delete('peek');
    params.delete('span');
    const rest = params.toString();
    sessionStorage.setItem(LIST_STATE_KEY, rest === '' ? url.pathname : `${url.pathname}?${rest}`);
  } catch {
    // Storage can be unavailable or blocked; the back link falls back to a default.
  }
}

/** Query string of the remembered page, empty when there is none. */
export function readTraceListParams(): URLSearchParams {
  const remembered = readTraceListState() ?? '';
  const at = remembered.indexOf('?');
  return new URLSearchParams(at === -1 ? '' : remembered.slice(at));
}

/** Path and query string of the remembered page. */
export function readTraceListState(): string | null {
  try {
    return sessionStorage.getItem(LIST_STATE_KEY);
  } catch {
    return null;
  }
}

/** Target of "Back to traces": the remembered page, else the list of the project. */
export function traceListHref(projectId?: string | null): string {
  const remembered = readTraceListState();
  // A bare `?...` was stored by a version that kept the query only.
  if (remembered?.includes('?')) return remembered.startsWith('?') ? `${TRACE_VIEW_PATHS.traces}${remembered}` : remembered;
  return projectId ? `${TRACE_VIEW_PATHS.traces}?project=${encodeURIComponent(projectId)}` : TRACE_VIEW_PATHS.traces;
}
