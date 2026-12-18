/** The span fields the trace analysis reads. Backend rows (Date) and API records (ISO strings) both fit. */
export interface TraceSpanLike {
  span_id: string;
  parent_span_id: string | null;
  service_name: string;
  operation_name: string;
  start_time: string | Date;
  end_time: string | Date;
  duration_ms: number;
  kind: string | null;
  status_code: string | null;
}

export type SpanNode<T extends TraceSpanLike = TraceSpanLike> = T & {
  children: SpanNode<T>[];
  depth: number;
};

/** Milliseconds since epoch of a timestamp, NaN when it cannot be parsed. A Date goes through getTime(), never Date.parse. */
export function toMs(value: string | Date): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

/**
 * Build a tree of SpanNodes from a flat list of spans.
 * Spans whose parent_span_id is absent or not found in the list become root nodes.
 * Nodes at each level are sorted by start_time ascending.
 */
export function buildSpanTree<T extends TraceSpanLike>(spans: T[]): SpanNode<T>[] {
  const spanMap = new Map<string, SpanNode<T>>();
  const rootSpans: SpanNode<T>[] = [];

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

  const sortByTime = (a: SpanNode<T>, b: SpanNode<T>) => toMs(a.start_time) - toMs(b.start_time);

  // Sort every level and set depths, iteratively so a deep chain cannot overflow the stack.
  rootSpans.sort(sortByTime);
  const stack: SpanNode<T>[] = [...rootSpans];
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
