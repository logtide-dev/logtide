import type { SpanRecord } from '$lib/api/traces';
import type { SpanNode } from './trace-tree';

export interface SpanTiming {
  start: number;
  end: number;
  duration: number;
  self: number;
}

/**
 * Visit every node once, parents before children (depth-first, children in order), without
 * trusting the tree to be acyclic. Iterative, so a deep chain cannot overflow the stack.
 */
function walk(roots: SpanNode[], visit: (node: SpanNode) => void): void {
  const seen = new Set<string>();
  const stack: SpanNode[] = [];
  for (let i = roots.length - 1; i >= 0; i--) stack.push(roots[i]);
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node.span_id)) continue;
    seen.add(node.span_id);
    visit(node);
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
  }
}

function nodeInterval(node: SpanRecord): { start: number; end: number } {
  const parsedStart = Date.parse(node.start_time);
  const start = Number.isFinite(parsedStart) ? parsedStart : 0;
  const parsedEnd = Date.parse(node.end_time);
  let end = Number.isFinite(parsedEnd) ? parsedEnd : start + (Number(node.duration_ms) || 0);
  if (end < start) end = start;
  return { start, end };
}

/** Length of the union of intervals, each clipped to [lo, hi]. */
function unionLength(intervals: Array<[number, number]>, lo: number, hi: number): number {
  const clipped = intervals
    .map(([s, e]): [number, number] => [Math.max(s, lo), Math.min(e, hi)])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = 0;
  let curEnd = -Infinity;
  for (const [s, e] of clipped) {
    if (s > curEnd) {
      if (curEnd > -Infinity) total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    } else if (e > curEnd) {
      curEnd = e;
    }
  }
  if (curEnd > -Infinity) total += curEnd - curStart;
  return total;
}

export function spanTimings(roots: SpanNode[]): Map<string, SpanTiming> {
  const timings = new Map<string, SpanTiming>();
  walk(roots, (node) => {
    const { start, end } = nodeInterval(node);
    timings.set(node.span_id, { start, end, duration: end - start, self: 0 });
  });
  walk(roots, (node) => {
    const timing = timings.get(node.span_id)!;
    const children: Array<[number, number]> = [];
    for (const child of node.children) {
      const t = timings.get(child.span_id);
      if (t) children.push([t.start, t.end]);
    }
    const covered = unionLength(children, timing.start, timing.end);
    timing.self = Math.max(0, timing.duration - covered);
  });
  return timings;
}

export interface CriticalPath {
  ids: Set<string>;
  time: Map<string, number>;
}

export function criticalPath(roots: SpanNode[], timings: Map<string, SpanTiming>): CriticalPath {
  const ids = new Set<string>();
  const time = new Map<string, number>();

  let root: SpanNode | null = null;
  for (const candidate of roots) {
    const t = timings.get(candidate.span_id);
    if (!t) continue;
    if (!root) {
      root = candidate;
      continue;
    }
    const best = timings.get(root.span_id)!;
    if (t.duration > best.duration || (t.duration === best.duration && t.start < best.start)) {
      root = candidate;
    }
  }
  if (!root) return { ids, time };

  const add = (id: string, ms: number) => {
    ids.add(id);
    time.set(id, (time.get(id) ?? 0) + ms);
  };

  // Each span is walked over a window [lo, hi]: from the cursor (starting at hi) back to lo,
  // the child whose end, clipped to the cursor, is latest is picked (ties: the earliest
  // clipped start, then child order), the gap before its end is the span's own time, and
  // the cursor moves to the child's clipped start. Children sorted by end descending are
  // swept once with a pointer: the ones ending at or after the cursor all clip to the
  // cursor, so the earliest clipped start among them wins, and every other one of them
  // starts at or after the new cursor and can never be picked. O(k log k) for k children,
  // iterative over the picks.
  const visited = new Set<string>();
  const pending: Array<{ node: SpanNode; lo: number; hi: number }> = [];
  const rootTiming = timings.get(root.span_id)!;
  visited.add(root.span_id);
  pending.push({ node: root, lo: rootTiming.start, hi: rootTiming.end });

  while (pending.length > 0) {
    const { node, lo, hi } = pending.pop()!;
    add(node.span_id, 0);
    const children: Array<{ node: SpanNode; end: number; clippedStart: number; index: number }> = [];
    for (const child of node.children) {
      const t = timings.get(child.span_id);
      if (!t || visited.has(child.span_id)) continue;
      children.push({ node: child, end: t.end, clippedStart: Math.max(t.start, lo), index: children.length });
    }
    children.sort((a, b) => b.end - a.end || a.index - b.index);

    let next = 0;
    let cursor = hi;
    let own = 0;
    while (cursor > lo) {
      let pick: (typeof children)[number] | null = null;
      while (next < children.length && children[next].end >= cursor) {
        const c = children[next++];
        if (c.clippedStart < cursor && (!pick || c.clippedStart < pick.clippedStart)) pick = c;
      }
      if (pick) {
        visited.add(pick.node.span_id);
        pending.push({ node: pick.node, lo: pick.clippedStart, hi: cursor });
        cursor = pick.clippedStart;
        continue;
      }
      if (next >= children.length || children[next].end <= lo) break;
      // Nothing reaches the cursor: idle back to the latest remaining end.
      own += cursor - children[next].end;
      cursor = children[next].end;
    }
    own += Math.max(0, cursor - lo);
    add(node.span_id, own);
  }
  return { ids, time };
}

export interface ServiceShare {
  service: string;
  selfMs: number;
  percent: number;
}

export function serviceShares(roots: SpanNode[], timings: Map<string, SpanTiming>): ServiceShare[] {
  const byService = new Map<string, number>();
  walk(roots, (node) => {
    const t = timings.get(node.span_id);
    if (!t) return;
    byService.set(node.service_name, (byService.get(node.service_name) ?? 0) + t.self);
  });
  let total = 0;
  for (const ms of byService.values()) total += ms;
  return [...byService.entries()]
    .map(([service, selfMs]) => ({ service, selfMs, percent: total > 0 ? (selfMs / total) * 100 : 0 }))
    .sort((a, b) => b.selfMs - a.selfMs || a.service.localeCompare(b.service));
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

export type StatsGroupBy = 'service' | 'operation' | 'kind' | 'status';

export interface StatsRow {
  key: string;
  count: number;
  errors: number;
  totalMs: number;
  selfMs: number;
  criticalMs: number;
}

function groupKey(node: SpanNode, by: StatsGroupBy): string {
  switch (by) {
    case 'service':
      return node.service_name;
    case 'operation':
      return node.operation_name;
    case 'kind':
      return node.kind ?? 'UNSPECIFIED';
    case 'status':
      return node.status_code ?? 'UNSET';
  }
}

export function traceStats(
  roots: SpanNode[],
  timings: Map<string, SpanTiming>,
  cp: CriticalPath,
  by: StatsGroupBy
): StatsRow[] {
  const groups = new Map<string, StatsRow>();
  walk(roots, (node) => {
    const t = timings.get(node.span_id);
    if (!t) return;
    const key = groupKey(node, by);
    let row = groups.get(key);
    if (!row) {
      row = { key, count: 0, errors: 0, totalMs: 0, selfMs: 0, criticalMs: 0 };
      groups.set(key, row);
    }
    row.count += 1;
    if (node.status_code === 'ERROR') row.errors += 1;
    row.totalMs += t.duration;
    row.selfMs += t.self;
    row.criticalMs += cp.time.get(node.span_id) ?? 0;
  });
  return [...groups.values()].sort((a, b) => b.totalMs - a.totalMs || a.key.localeCompare(b.key));
}
