import type { TraceFilters } from '$lib/api/traces';

// Traces list state that lives in the URL, next to the shared scope params
// (`project`, `range` or `from`+`to`) which are owned by the scope store and
// never touched here.

export type TraceTab = 'traces' | 'operations' | 'map';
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
  /** First of `services`. Legacy, removed with the old explorer. */
  service?: string;
  /** Exact span operation filter, used by the Operations tab. */
  operation?: string;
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
  /** Derived from `tab` for the old explorer. */
  view: 'list' | 'map';
}

export const DEFAULT_TRACE_SORT_BY: TraceUrlFilters['sortBy'] = 'start_time';
export const DEFAULT_TRACE_SORT_ORDER: TraceUrlFilters['sortOrder'] = 'desc';

const DEFAULT_TAB: TraceTab = 'traces';
const LIST_STATE_KEY = 'logtide_traces_list_state';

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
  const tabRaw = p.get('tab');
  const viewRaw = text(p.get('view'));
  const pageRaw = Number(p.get('page'));
  const sizeRaw = p.get('size');

  let tab: TraceTab = DEFAULT_TAB;
  if (tabRaw === 'operations' || tabRaw === 'map') tab = tabRaw;
  else if (tabRaw === null && viewRaw === 'map') tab = 'map';

  const pageSize =
    sizeRaw !== null
      ? (asPageSize(Number(sizeRaw)) ?? DEFAULT_PAGE_SIZE)
      : (asPageSize(storedPageSize) ?? DEFAULT_PAGE_SIZE);

  const services = cleanServices(p.getAll('service'));

  const filters: TraceUrlFilters = {
    services,
    sortBy: sortBy === 'duration' ? 'duration' : DEFAULT_TRACE_SORT_BY,
    sortOrder: sortOrder === 'asc' ? 'asc' : DEFAULT_TRACE_SORT_ORDER,
    page: Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1,
    tab,
    pageSize,
    view: tab === 'map' ? 'map' : 'list',
  };

  if (services.length > 0) filters.service = services[0];
  const operation = text(p.get('operation'));
  if (operation !== undefined) filters.operation = operation;
  const rootOperation = text(p.get('rootOperation'));
  if (rootOperation !== undefined) filters.rootOperation = rootOperation;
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
 * Writes only the keys present in `filters`; defaults and empty values are
 * removed so shared links stay short. Scope params are left alone.
 */
export function writeTraceFilters(url: URL, filters: Partial<TraceUrlFilters>): URL {
  const next = new URL(url.href);
  const p = next.searchParams;

  if ('services' in filters) {
    p.delete('service');
    for (const v of cleanServices(filters.services ?? [])) p.append('service', v);
  } else if ('service' in filters) {
    p.delete('service');
    const v = filters.service?.trim();
    if (v) p.set('service', v);
  }
  if ('operation' in filters) setOrDelete(p, 'operation', filters.operation);
  if ('rootOperation' in filters) setOrDelete(p, 'rootOperation', filters.rootOperation);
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

  if ('viewId' in filters) {
    // Clearing a view id must not drop a legacy view=map.
    if (filters.viewId) p.set('view', filters.viewId);
    else if (!isLegacyView(p.get('view'))) p.delete('view');
  }

  // `tab` wins over the deprecated `view` field, which only the old explorer sends.
  const tab = 'tab' in filters ? filters.tab : 'view' in filters ? (filters.view === 'map' ? 'map' : 'traces') : undefined;
  if ('tab' in filters || 'view' in filters) {
    setOrDelete(p, 'tab', tab === 'traces' || tab === undefined ? undefined : tab);
    if (isLegacyView(p.get('view'))) p.delete('view');
  }

  return next;
}

function rootServiceOf(filters: TraceUrlFilters): string[] | undefined {
  return filters.services.length > 0 ? filters.services : undefined;
}

/**
 * Maps URL state and the resolved range onto the API list query. `legacyPageSize` is for the
 * old explorer only: it keeps the single `service` filter and its own page size.
 */
export function toListQuery(
  filters: TraceUrlFilters,
  range: { from: Date; to: Date },
  projectId: string,
  legacyPageSize?: number
): TraceFilters {
  const limit = legacyPageSize ?? filters.pageSize;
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
  if (services) {
    if (legacyPageSize !== undefined) query.service = services.length === 1 ? services[0] : services;
    else query.rootService = services;
  }
  if (filters.operation) query.operation = filters.operation;
  if (filters.rootOperation) query.operationExact = filters.rootOperation;
  if (filters.status === 'errors') query.error = true;
  else if (filters.status === 'ok') query.error = false;
  if (filters.minDuration !== undefined) query.minDurationMs = filters.minDuration;
  if (filters.maxDuration !== undefined) query.maxDurationMs = filters.maxDuration;
  if (filters.attr) query.attr = filters.attr;
  return query;
}

/** Same filters as the list, without sort or paging. */
export function toFacetsQuery(
  filters: TraceUrlFilters,
  range: { from: Date; to: Date },
  projectId: string,
  limit: number
): Omit<TraceFilters, 'sortBy' | 'sortOrder' | 'limit' | 'offset'> & { limit: number } {
  const { sortBy: _sortBy, sortOrder: _sortOrder, offset: _offset, limit: _limit, ...rest } = toListQuery(
    filters,
    range,
    projectId
  );
  return { ...rest, limit };
}

/** Only the filters the volume series depends on. */
export function toVolumeQuery(
  filters: TraceUrlFilters,
  range: { from: Date; to: Date },
  projectId: string
): { projectId: string; from: string; to: string; rootService?: string[]; operation?: string } {
  const query: { projectId: string; from: string; to: string; rootService?: string[]; operation?: string } = {
    projectId,
    from: range.from.toISOString(),
    to: range.to.toISOString(),
  };
  const services = rootServiceOf(filters);
  if (services) query.rootService = services;
  if (filters.operation) query.operation = filters.operation;
  return query;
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

/** Remembers the list query string (without `peek`) so "Back to traces" can restore it. */
export function rememberTraceListState(search: string): void {
  try {
    const params = new URLSearchParams(search);
    params.delete('peek');
    const rest = params.toString();
    sessionStorage.setItem(LIST_STATE_KEY, rest === '' ? '' : `?${rest}`);
  } catch {
    // Storage can be unavailable or blocked; the back link falls back to a default.
  }
}

export function readTraceListState(): string | null {
  try {
    return sessionStorage.getItem(LIST_STATE_KEY);
  } catch {
    return null;
  }
}
