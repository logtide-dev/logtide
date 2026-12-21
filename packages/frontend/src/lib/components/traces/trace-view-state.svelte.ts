import type { SpanRecord, TraceRecord } from '$lib/api/traces';
import { buildSpanTree, type SpanNode } from '$lib/utils/trace-tree';
import {
  ancestorsOf,
  criticalPath,
  displayRows,
  serviceShares,
  spanTimings,
  type CriticalPath,
  type DisplayRow,
  type ServiceShare,
  type SpanTiming,
} from '$lib/utils/trace-analysis';
import { adjustClockSkew } from '$lib/utils/clock-skew';
import { mergeServiceOrder } from '$lib/stores/service-colors';
import { attrText } from './span-semantics';

/** Spans the API returns for one trace. Above this the view says it is truncated. */
export const SPAN_CAP = 10000;
export const MAX_PINS = 3;
export const DOCK_STORAGE_KEY = 'logtide_trace_dock';
export const PINS_STORAGE_PREFIX = 'logtide_trace_pins:';

export type TraceViewMode = 'waterfall' | 'flame' | 'stats';
export type TraceDock = 'right' | 'bottom';
export type TraceColorBy = 'service' | 'status' | 'kind';
export interface TraceWindow {
  from: number;
  to: number;
}

export interface TraceViewStateInput {
  spans: () => SpanRecord[];
  trace: () => TraceRecord | null;
  /** Spans the trace summary says exist; may exceed the stored spans. */
  total: () => number;
  /** Scopes the persisted pins. Read once, create the state per project. */
  projectId: () => string;
  /** Sorted services of the whole project, so a service keeps its colour across traces. Default none. */
  projectServices?: () => string[];
}

function readStorage(key: string): string | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch {
    // storage unavailable
  }
}

function readDock(): TraceDock {
  return readStorage(DOCK_STORAGE_KEY) === 'bottom' ? 'bottom' : 'right';
}

function readPins(projectId: string): string[] {
  const raw = readStorage(PINS_STORAGE_PREFIX + projectId);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && !out.includes(item)) out.push(item);
    }
    return out.slice(0, MAX_PINS);
  } catch {
    return [];
  }
}

function compareTimed(timings: Map<string, SpanTiming>) {
  return (a: string, b: string) => {
    const diff = (timings.get(a)?.start ?? 0) - (timings.get(b)?.start ?? 0);
    if (diff !== 0) return diff;
    return a < b ? -1 : a > b ? 1 : 0;
  };
}

/**
 * Lowercased text search looks in: operation, service, span id, attribute and resource
 * attribute keys and values. Parts are joined by a newline, which a search box cannot hold,
 * so a query never matches across two parts.
 */
function searchHaystack(span: SpanRecord): string {
  const parts = [span.operation_name, span.service_name, span.span_id];
  for (const bag of [span.attributes, span.resource_attributes]) {
    if (!bag) continue;
    for (const [key, value] of Object.entries(bag)) parts.push(key, attrText(value));
  }
  return parts.join('\n').toLowerCase();
}

export function createTraceViewState(input: TraceViewStateInput) {
  const projectId = input.projectId();

  // ---- user state ----
  let view = $state<TraceViewMode>('waterfall');
  let dock = $state<TraceDock>(readDock());
  // null means "the whole trace", so the window follows the trace when spans load late.
  let requestedWindow = $state<TraceWindow | null>(null);
  let selectedSpanId = $state<string | null>(null);
  let collapsed = $state<Set<string>>(new Set());
  let expandedMerges = $state<Set<string>>(new Set());
  let query = $state('');
  let matchIndex = $state(-1);
  let criticalPathOn = $state(false);
  let errorsOnly = $state(false);
  let serviceFilter = $state<string | null>(null);
  let pinned = $state<string[]>(readPins(projectId));
  let colorBy = $state<TraceColorBy>('service');

  // ---- derived ----
  // Cross-service clock skew is corrected for display only; raw times stay on `clock_skew`.
  const skew = $derived(adjustClockSkew(input.spans()));
  const roots = $derived<SpanNode[]>(buildSpanTree(skew.spans));
  const timings = $derived<Map<string, SpanTiming>>(spanTimings(roots));
  const critical = $derived<CriticalPath>(criticalPath(roots, timings));
  const shares = $derived<ServiceShare[]>(serviceShares(roots, timings));

  const bounds = $derived.by(() => {
    let start = Infinity;
    let end = -Infinity;
    for (const t of timings.values()) {
      if (t.start < start) start = t.start;
      if (t.end > end) end = t.end;
    }
    if (start === Infinity) {
      const trace = input.trace();
      const parsed = trace ? Date.parse(trace.start_time) : NaN;
      const from = Number.isFinite(parsed) ? parsed : 0;
      return { start: from, duration: Math.max(0, Number(trace?.duration_ms) || 0) };
    }
    return { start, duration: Math.max(0, end - start) };
  });
  const traceStart = $derived(bounds.start);
  const traceDuration = $derived(bounds.duration);

  /**
   * The order every view colours services by: the project's services first, then the trace's own
   * services the project list does not know yet (sorted). Without a project list it is the sorted trace services.
   */
  const services = $derived<string[]>(
    mergeServiceOrder(
      input.projectServices?.() ?? [],
      [...new Set(input.spans().map((s) => s.service_name))].sort()
    )
  );

  const allRows = $derived<DisplayRow[]>(displayRows(roots, collapsed, expandedMerges, timings));

  /** Ids of the spans whose subtree holds an error. Iterative post-order, safe on deep traces. */
  const errorSubtree = $derived.by(() => {
    const has = new Set<string>();
    const seen = new Set<string>();
    const stack: Array<{ node: SpanNode; done: boolean }> = [];
    for (let i = roots.length - 1; i >= 0; i--) stack.push({ node: roots[i], done: false });
    while (stack.length > 0) {
      const frame = stack.pop()!;
      const { node } = frame;
      if (frame.done) {
        if (node.status_code === 'ERROR' || node.children.some((c) => has.has(c.span_id))) has.add(node.span_id);
        continue;
      }
      if (seen.has(node.span_id)) continue;
      seen.add(node.span_id);
      stack.push({ node, done: true });
      for (let i = node.children.length - 1; i >= 0; i--) stack.push({ node: node.children[i], done: false });
    }
    return has;
  });

  const rows = $derived<DisplayRow[]>(
    errorsOnly ? allRows.filter((r) => errorSubtree.has(r.node.span_id)) : allRows
  );

  const errorIds = $derived.by(() => {
    const ids = input
      .spans()
      .filter((s) => s.status_code === 'ERROR')
      .map((s) => s.span_id);
    return [...new Set(ids)].sort(compareTimed(timings));
  });

  // Built once per span list, not per keystroke.
  const haystacks = $derived(input.spans().map((s) => ({ id: s.span_id, text: searchHaystack(s) })));

  const matches = $derived.by(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return [] as string[];
    const ids = haystacks.filter((h) => h.text.includes(needle)).map((h) => h.id);
    return [...new Set(ids)].sort(compareTimed(timings));
  });

  const knownIds = $derived(new Set(input.spans().map((s) => s.span_id)));
  const truncated = $derived(input.spans().length >= SPAN_CAP && input.total() > input.spans().length);

  // ---- window ----
  const minWidth = $derived(Math.min(traceDuration, Math.max(1, traceDuration / 10000)));

  function clampWindow(from: number, to: number): TraceWindow {
    const duration = traceDuration;
    const width = Math.min(duration, Math.max(minWidth, to - from));
    const start = Math.min(Math.max(from, 0), duration - width);
    return { from: start, to: start + width };
  }

  const windowValue = $derived<TraceWindow>(
    requestedWindow && traceDuration > 0
      ? clampWindow(requestedWindow.from, requestedWindow.to)
      : { from: 0, to: traceDuration }
  );

  function zoomTo(from: number, to: number): void {
    if (traceDuration <= 0 || !Number.isFinite(from) || !Number.isFinite(to)) return;
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    const width = Math.max(minWidth, hi - lo);
    const center = (lo + hi) / 2;
    requestedWindow = clampWindow(center - width / 2, center + width / 2);
  }

  /** `factor` scales the window width (below 1 zooms in). The anchor offset keeps its screen position. */
  function zoomBy(factor: number, anchor?: number): void {
    if (traceDuration <= 0 || !Number.isFinite(factor) || factor <= 0) return;
    const { from, to } = windowValue;
    const width = to - from;
    const at = anchor !== undefined && Number.isFinite(anchor) ? Math.min(Math.max(anchor, from), to) : from + width / 2;
    const ratio = width > 0 ? (at - from) / width : 0.5;
    const nextWidth = Math.min(traceDuration, Math.max(minWidth, width * factor));
    const nextFrom = at - ratio * nextWidth;
    requestedWindow = clampWindow(nextFrom, nextFrom + nextWidth);
  }

  function pan(deltaMs: number): void {
    if (traceDuration <= 0 || !Number.isFinite(deltaMs)) return;
    const { from, to } = windowValue;
    requestedWindow = clampWindow(from + deltaMs, to + deltaMs);
  }

  function fit(): void {
    requestedWindow = null;
  }

  // ---- selection / tree ----
  function select(id: string | null): void {
    selectedSpanId = id !== null && knownIds.has(id) ? id : null;
  }

  function toggle(id: string): void {
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    collapsed = next;
  }

  function expandAll(): void {
    collapsed = new Set();
  }

  function collapseAll(): void {
    const next = new Set<string>();
    const seen = new Set<string>();
    const stack = [...roots];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (seen.has(node.span_id)) continue;
      seen.add(node.span_id);
      if (node.children.length > 0) next.add(node.span_id);
      for (const child of node.children) stack.push(child);
    }
    collapsed = next;
  }

  function deepestVisible(): number {
    let deepest = 0;
    for (const row of allRows) if (row.depth > deepest) deepest = row.depth;
    return deepest;
  }

  /** Show one more level: open the visible collapsed rows on the shallowest level that has any. */
  function expandLevel(): void {
    const closed = allRows.filter(
      (row) => row.merged === null && row.node.children.length > 0 && collapsed.has(row.node.span_id)
    );
    if (closed.length === 0) return;
    const level = closed.reduce((min, row) => Math.min(min, row.depth), Infinity);
    const next = new Set(collapsed);
    for (const row of closed) if (row.depth === level) next.delete(row.node.span_id);
    collapsed = next;
  }

  /** Hide the deepest visible level by collapsing the parents of its rows. */
  function collapseLevel(): void {
    const deepest = deepestVisible();
    if (deepest === 0) return;
    const next = new Set(collapsed);
    for (const row of allRows) {
      if (row.depth === deepest - 1 && row.node.children.length > 0) next.add(row.node.span_id);
    }
    collapsed = next;
  }

  function reveal(id: string): void {
    if (!knownIds.has(id)) return;
    const nextCollapsed = new Set(collapsed);
    for (const ancestor of ancestorsOf(id, roots)) nextCollapsed.delete(ancestor);
    collapsed = nextCollapsed;
    // Rows are recomputed on read, so ask displayRows directly for the merged row hiding the id.
    for (const row of displayRows(roots, nextCollapsed, expandedMerges, timings)) {
      if (row.merged && row.merged.some((m) => m.span_id === id)) {
        const next = new Set(expandedMerges);
        next.add(row.key);
        expandedMerges = next;
        break;
      }
    }
  }

  // ---- search / errors ----
  function setQuery(q: string): void {
    query = q;
    matchIndex = -1;
  }

  function jump(ids: string[], index: number): void {
    const id = ids[index];
    if (id === undefined) return;
    reveal(id);
    selectedSpanId = id;
  }

  function nextMatch(): void {
    const n = matches.length;
    if (n === 0) return;
    matchIndex = matchIndex < 0 || matchIndex >= n ? 0 : (matchIndex + 1) % n;
    jump(matches, matchIndex);
  }

  function prevMatch(): void {
    const n = matches.length;
    if (n === 0) return;
    matchIndex = matchIndex < 0 || matchIndex >= n ? n - 1 : (matchIndex - 1 + n) % n;
    jump(matches, matchIndex);
  }

  function errorIndexFrom(direction: 1 | -1): number {
    const n = errorIds.length;
    if (n === 0) return -1;
    const current = selectedSpanId;
    const at = current === null ? -1 : errorIds.indexOf(current);
    if (at >= 0) return (at + direction + n) % n;
    const pivot = current === null ? null : timings.get(current)?.start;
    if (pivot === undefined || pivot === null) return direction === 1 ? 0 : n - 1;
    if (direction === 1) {
      const idx = errorIds.findIndex((id) => (timings.get(id)?.start ?? 0) > pivot);
      return idx === -1 ? 0 : idx;
    }
    for (let i = n - 1; i >= 0; i--) {
      if ((timings.get(errorIds[i])?.start ?? 0) < pivot) return i;
    }
    return n - 1;
  }

  function nextError(): void {
    jump(errorIds, errorIndexFrom(1));
  }

  function prevError(): void {
    jump(errorIds, errorIndexFrom(-1));
  }

  /** Drop everything tied to one trace (zoom, selection, tree, search). Preferences and pins stay. */
  function reset(): void {
    requestedWindow = null;
    selectedSpanId = null;
    collapsed = new Set();
    expandedMerges = new Set();
    query = '';
    matchIndex = -1;
    serviceFilter = null;
  }

  // ---- persistence ----
  function setDock(value: TraceDock): void {
    dock = value;
    writeStorage(DOCK_STORAGE_KEY, value);
  }

  /** Pin or unpin a column key. Returns false when the cap is hit and nothing changed. */
  function togglePin(key: string): boolean {
    let next: string[];
    if (pinned.includes(key)) {
      next = pinned.filter((k) => k !== key);
    } else {
      if (pinned.length >= MAX_PINS) return false;
      next = [...pinned, key];
    }
    pinned = next;
    writeStorage(PINS_STORAGE_PREFIX + projectId, JSON.stringify(next));
    return true;
  }

  return {
    get view() { return view; },
    set view(v: TraceViewMode) { view = v; },
    get dock() { return dock; },
    set dock(v: TraceDock) { setDock(v); },
    get window() { return windowValue; },
    get selectedSpanId() { return selectedSpanId; },
    get collapsed() { return collapsed; },
    get expandedMerges() { return expandedMerges; },
    get query() { return query; },
    get matches() { return matches; },
    get matchIndex() { return matchIndex; },
    get criticalPathOn() { return criticalPathOn; },
    set criticalPathOn(v: boolean) { criticalPathOn = v; },
    get errorsOnly() { return errorsOnly; },
    set errorsOnly(v: boolean) { errorsOnly = v; },
    get serviceFilter() { return serviceFilter; },
    set serviceFilter(v: string | null) { serviceFilter = v; },
    get pinned() { return pinned; },
    get colorBy() { return colorBy; },
    set colorBy(v: TraceColorBy) { colorBy = v; },

    get spans() { return skew.spans; },
    get clockSkew() { return { count: skew.adjustedCount, maxDeltaMs: skew.maxDeltaMs }; },
    get roots() { return roots; },
    get timings() { return timings; },
    get critical() { return critical; },
    get shares() { return shares; },
    get services() { return services; },
    get serviceOrder() { return services; },
    get rows() { return rows; },
    get traceStart() { return traceStart; },
    get traceDuration() { return traceDuration; },
    get errorIds() { return errorIds; },
    get total() { return input.total(); },
    get truncated() { return truncated; },

    zoomTo, zoomBy, pan, fit,
    select, toggle, expandAll, collapseAll, expandLevel, collapseLevel,
    setQuery, nextMatch, prevMatch, nextError, prevError, reveal,
    togglePin, reset,
  };
}

export type TraceViewState = ReturnType<typeof createTraceViewState>;
