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

  // A span whose ancestor chain reaches itself is part of a cycle: make it a root. Each
  // chain is followed once (memoized), so this is linear even for deep or cyclic input.
  const onCycle = new Map<string, boolean>();
  for (const span of spans) {
    if (onCycle.has(span.span_id)) continue;
    const path: string[] = [];
    const inPath = new Map<string, number>();
    let id: string | null | undefined = span.span_id;
    while (id && spanMap.has(id) && !onCycle.has(id)) {
      if (inPath.has(id)) {
        // The path from the first visit of `id` onwards is the cycle.
        for (let i = inPath.get(id)!; i < path.length; i++) onCycle.set(path[i], true);
        break;
      }
      inPath.set(id, path.length);
      path.push(id);
      id = spanMap.get(id)!.parent_span_id;
    }
    for (const visited of path) if (!onCycle.has(visited)) onCycle.set(visited, false);
  }

  for (const span of spans) {
    const node = spanMap.get(span.span_id)!;
    if (span.parent_span_id && spanMap.has(span.parent_span_id) && !onCycle.get(span.span_id)) {
      spanMap.get(span.parent_span_id)!.children.push(node);
    } else {
      rootSpans.push(node);
    }
  }

  const sortByTime = (a: SpanNode, b: SpanNode) =>
    new Date(a.start_time).getTime() - new Date(b.start_time).getTime();

  // Sort every level and set depths, iteratively so a deep chain cannot overflow the stack.
  rootSpans.sort(sortByTime);
  const stack: SpanNode[] = [...rootSpans];
  while (stack.length > 0) {
    const node = stack.pop()!;
    node.children.sort(sortByTime);
    for (const child of node.children) {
      child.depth = node.depth + 1;
      stack.push(child);
    }
  }

  return rootSpans;
}

// Service colours come from the dedicated categorical palette (`--trace-1` to `--trace-8`, see app.css):
// eight distinct hues, none red because red means error.
const SERVICE_COLOR_TOKENS = Array.from({ length: 8 }, (_, i) => `--trace-${i + 1}`);

function hashText(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Token name (for example `--trace-1`) for a service: its position in the trace's (sorted) service list
 * picks a token, wrapping after eight. A service missing from the list falls back to a stable hash.
 * Stable within one trace as long as `services` is.
 */
export function serviceColorToken(service: string, services: string[]): string {
  const index = services.indexOf(service);
  const slot = index >= 0 ? index : hashText(service);
  return SERVICE_COLOR_TOKENS[slot % SERVICE_COLOR_TOKENS.length];
}

/** CSS colour for a service, see `serviceColorToken`. */
export function serviceColorVar(service: string, services: string[]): string {
  return `hsl(var(${serviceColorToken(service, services)}))`;
}
