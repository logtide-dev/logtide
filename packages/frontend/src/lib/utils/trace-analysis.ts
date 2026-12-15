import type { SpanRecord } from '$lib/api/traces';
import { toMs, type SpanTiming } from '@logtide/shared';
import type { SpanNode } from './trace-tree';

export { spanTimings, criticalPath, serviceShares, traceStats } from '@logtide/shared';
export type { SpanTiming, CriticalPath, ServiceShare, StatsGroupBy, StatsRow } from '@logtide/shared';

function nodeInterval(node: SpanRecord): { start: number; end: number } {
  const parsedStart = toMs(node.start_time);
  const start = Number.isFinite(parsedStart) ? parsedStart : 0;
  const parsedEnd = toMs(node.end_time);
  let end = Number.isFinite(parsedEnd) ? parsedEnd : start + (Number(node.duration_ms) || 0);
  if (end < start) end = start;
  return { start, end };
}

export interface DisplayRow {
  key: string;
  node: SpanNode;
  depth: number;
  merged: SpanNode[] | null;
  start: number;
  end: number;
}

const MERGE_THRESHOLD = 5;

function sortedChildren(node: SpanNode, interval: (node: SpanNode) => { start: number; end: number }): SpanNode[] {
  return [...node.children].sort((a, b) => {
    const diff = interval(a).start - interval(b).start;
    if (diff !== 0) return diff;
    return a.span_id < b.span_id ? -1 : a.span_id > b.span_id ? 1 : 0;
  });
}

function mergeable(node: SpanNode): boolean {
  return node.children.length === 0 && node.status_code !== 'ERROR';
}

/** Rows of the waterfall: start and end come from `timings` (spans missing there fall back to their own times). */
export function displayRows(
  roots: SpanNode[],
  collapsed: Set<string>,
  expandedMerges: Set<string>,
  timings: Map<string, SpanTiming>
): DisplayRow[] {
  const rows: DisplayRow[] = [];
  const seen = new Set<string>();
  const interval = (node: SpanNode) => timings.get(node.span_id) ?? nodeInterval(node);

  const pushSingle = (node: SpanNode, depth: number) => {
    const { start, end } = interval(node);
    rows.push({ key: node.span_id, node, depth, merged: null, start, end });
  };

  // Iterative depth-first emit: one frame per open sibling list.
  const stack: Array<{ nodes: SpanNode[]; depth: number; i: number }> = [{ nodes: roots, depth: 0, i: 0 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    const { nodes, depth } = frame;
    if (frame.i >= nodes.length) {
      stack.pop();
      continue;
    }
    const node = nodes[frame.i];
    if (mergeable(node)) {
      let j = frame.i + 1;
      while (
        j < nodes.length &&
        mergeable(nodes[j]) &&
        nodes[j].service_name === node.service_name &&
        nodes[j].operation_name === node.operation_name
      ) {
        j++;
      }
      const run = nodes.slice(frame.i, j);
      const key = `merge:${node.span_id}`;
      if (run.length >= MERGE_THRESHOLD && !expandedMerges.has(key)) {
        let start = Infinity;
        let end = -Infinity;
        for (const member of run) {
          seen.add(member.span_id);
          const t = interval(member);
          start = Math.min(start, t.start);
          end = Math.max(end, t.end);
        }
        rows.push({ key, node, depth, merged: run, start, end });
      } else {
        for (const member of run) {
          if (seen.has(member.span_id)) continue;
          seen.add(member.span_id);
          pushSingle(member, depth);
        }
      }
      frame.i = j;
      continue;
    }
    frame.i++;
    if (!seen.has(node.span_id)) {
      seen.add(node.span_id);
      pushSingle(node, depth);
      if (!collapsed.has(node.span_id)) stack.push({ nodes: sortedChildren(node, interval), depth: depth + 1, i: 0 });
    }
  }
  return rows;
}

/** Ids from the root down to the direct parent of the span. Empty for roots and unknown ids. */
export function ancestorsOf(spanId: string, roots: SpanNode[]): string[] {
  // Same depth-first order as `walk`; the parent of each node is the one it was first reached from.
  const parent = new Map<string, string | null>();
  const stack: Array<{ node: SpanNode; parent: string | null }> = [];
  for (let i = roots.length - 1; i >= 0; i--) stack.push({ node: roots[i], parent: null });
  while (stack.length > 0) {
    const { node, parent: from } = stack.pop()!;
    if (parent.has(node.span_id)) continue;
    parent.set(node.span_id, from);
    if (node.span_id === spanId) {
      const path: string[] = [];
      for (let id = from; id !== null; id = parent.get(id) ?? null) path.push(id);
      return path.reverse();
    }
    for (let i = node.children.length - 1; i >= 0; i--) stack.push({ node: node.children[i], parent: node.span_id });
  }
  return [];
}

export function missingParentIds(spans: SpanRecord[]): Set<string> {
  const known = new Set(spans.map((s) => s.span_id));
  const missing = new Set<string>();
  for (const s of spans) {
    if (s.parent_span_id && !known.has(s.parent_span_id)) missing.add(s.span_id);
  }
  return missing;
}
