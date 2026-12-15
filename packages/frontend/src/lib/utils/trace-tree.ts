import type { SpanRecord } from '$lib/api/traces';

export interface SpanNode extends SpanRecord {
  children: SpanNode[];
  depth: number;
}

/**
 * Build a tree of SpanNodes from a flat list of spans.
 * Spans whose parent_span_id is absent or not found in the list become root nodes.
 * Nodes at each level are sorted by start_time ascending.
 */
export function buildSpanTree(spans: SpanRecord[]): SpanNode[] {
  const spanMap = new Map<string, SpanNode>();
  const rootSpans: SpanNode[] = [];

  for (const span of spans) {
    spanMap.set(span.span_id, { ...span, children: [], depth: 0 });
  }

  // A span whose ancestor chain reaches itself is part of a cycle: make it a root.
  const inCycle = (spanId: string): boolean => {
    const seen = new Set<string>([spanId]);
    let parentId = spanMap.get(spanId)!.parent_span_id;
    while (parentId && spanMap.has(parentId)) {
      if (parentId === spanId) return true;
      if (seen.has(parentId)) return false;
      seen.add(parentId);
      parentId = spanMap.get(parentId)!.parent_span_id;
    }
    return false;
  };

  for (const span of spans) {
    const node = spanMap.get(span.span_id)!;
    if (span.parent_span_id && spanMap.has(span.parent_span_id) && !inCycle(span.span_id)) {
      spanMap.get(span.parent_span_id)!.children.push(node);
    } else {
      rootSpans.push(node);
    }
  }

  const sortByTime = (a: SpanNode, b: SpanNode) =>
    new Date(a.start_time).getTime() - new Date(b.start_time).getTime();

  rootSpans.sort(sortByTime);

  function sortChildren(nodes: SpanNode[], depth: number) {
    nodes.sort(sortByTime);
    for (const node of nodes) {
      node.depth = depth;
      sortChildren(node.children, depth + 1);
    }
  }

  sortChildren(rootSpans, 0);

  return rootSpans;
}

/**
 * Flatten a span tree into a list, respecting the expandedSpans set.
 * Children of a collapsed span are excluded from the result.
 */
export function flattenTree(
  nodes: SpanNode[],
  expandedSpans: Set<string>,
  result: SpanNode[] = []
): SpanNode[] {
  for (const node of nodes) {
    result.push(node);
    if (expandedSpans.has(node.span_id)) {
      flattenTree(node.children, expandedSpans, result);
    }
  }
  return result;
}

// Service colours come from app tokens (tone colours; destructive stays reserved for errors).
// `--primary` and `--critical` are both violet, so only one of them is in the cycle. Services past
// the base set reuse the same tokens at 60% opacity, which keeps the first eight distinct.
const SERVICE_BASE_TOKENS = ['--info', '--warning', '--success', '--primary'] as const;
const SERVICE_STEP_OPACITY = 0.6;
const SERVICE_PALETTE_SIZE = SERVICE_BASE_TOKENS.length * 2;

function hashText(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Token name (for example `--info`) for a service: its position in the trace's service list
 * picks a token (with a 60% opacity step from the fifth service on), cycling after eight. A service missing from
 * the list falls back to a stable hash. Stable within one trace as long as `services` is.
 */
export function serviceColorToken(service: string, services: string[]): string {
  const index = services.indexOf(service);
  const slot = index >= 0 ? index : hashText(service);
  return SERVICE_BASE_TOKENS[(slot % SERVICE_PALETTE_SIZE) % SERVICE_BASE_TOKENS.length];
}

/** CSS colour for a service, see `serviceColorToken`. */
export function serviceColorVar(service: string, services: string[]): string {
  const index = services.indexOf(service);
  const slot = (index >= 0 ? index : hashText(service)) % SERVICE_PALETTE_SIZE;
  const token = serviceColorToken(service, services);
  return slot >= SERVICE_BASE_TOKENS.length ? `hsl(var(${token}) / ${SERVICE_STEP_OPACITY})` : `hsl(var(${token}))`;
}

/**
 * Return the left offset (0-100%) of a span bar within the trace window.
 * Returns 0 when traceDuration is 0 to avoid division by zero.
 */
export function getSpanLeft(
  span: SpanRecord,
  traceStartTime: number,
  traceDuration: number
): number {
  if (traceDuration === 0) return 0;
  const spanStart = new Date(span.start_time).getTime();
  return ((spanStart - traceStartTime) / traceDuration) * 100;
}

/**
 * Return the width (0-100%) of a span bar within the trace window.
 * Returns 100 when traceDuration is 0 to avoid division by zero.
 * Enforces a minimum of 0.5% so sub-millisecond spans remain visible.
 */
export function getSpanWidth(span: SpanRecord, traceDuration: number): number {
  if (traceDuration === 0) return 100;
  return Math.max((span.duration_ms / traceDuration) * 100, 0.5);
}
