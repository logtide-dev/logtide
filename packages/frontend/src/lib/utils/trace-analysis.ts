import type { SpanRecord } from '$lib/api/traces';
import type { SpanNode } from './trace-tree';

export interface SpanTiming {
  start: number;
  end: number;
  duration: number;
  self: number;
}

/** Visit every node once, parents before children, without trusting the tree to be acyclic. */
function walk(roots: SpanNode[], visit: (node: SpanNode) => void): void {
  const seen = new Set<string>();
  const go = (nodes: SpanNode[]) => {
    for (const node of nodes) {
      if (seen.has(node.span_id)) continue;
      seen.add(node.span_id);
      visit(node);
      go(node.children);
    }
  };
  go(roots);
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

  // Walk one span over the window [lo, hi]. Each child is used at most once and the
  // cursor strictly decreases, so this ends for any input.
  const visit = (node: SpanNode, lo: number, hi: number, visited: Set<string>) => {
    visited.add(node.span_id);
    add(node.span_id, 0);
    const unused = node.children.filter((c) => timings.has(c.span_id) && !visited.has(c.span_id));
    let cursor = hi;
    let own = 0;
    while (cursor > lo) {
      let pick: SpanNode | null = null;
      let pickStart = 0;
      let pickEnd = 0;
      for (const child of unused) {
        const t = timings.get(child.span_id)!;
        const cs = Math.max(t.start, lo);
        const ce = Math.min(t.end, cursor);
        if (ce <= cs) continue;
        if (!pick || ce > pickEnd || (ce === pickEnd && cs < pickStart)) {
          pick = child;
          pickStart = cs;
          pickEnd = ce;
        }
      }
      if (!pick) break;
      own += cursor - pickEnd;
      unused.splice(unused.indexOf(pick), 1);
      visit(pick, pickStart, pickEnd, visited);
      cursor = pickStart;
    }
    own += Math.max(0, cursor - lo);
    add(node.span_id, own);
  };

  const rootTiming = timings.get(root.span_id)!;
  visit(root, rootTiming.start, rootTiming.end, new Set());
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

function sortedChildren(node: SpanNode): SpanNode[] {
  return [...node.children].sort((a, b) => {
    const diff = nodeInterval(a).start - nodeInterval(b).start;
    if (diff !== 0) return diff;
    return a.span_id < b.span_id ? -1 : a.span_id > b.span_id ? 1 : 0;
  });
}

function mergeable(node: SpanNode): boolean {
  return node.children.length === 0 && node.status_code !== 'ERROR';
}

export function displayRows(
  roots: SpanNode[],
  collapsed: Set<string>,
  expandedMerges: Set<string>
): DisplayRow[] {
  const rows: DisplayRow[] = [];
  const seen = new Set<string>();

  const pushSingle = (node: SpanNode, depth: number) => {
    const { start, end } = nodeInterval(node);
    rows.push({ key: node.span_id, node, depth, merged: null, start, end });
  };

  const emit = (nodes: SpanNode[], depth: number) => {
    let i = 0;
    while (i < nodes.length) {
      const node = nodes[i];
      if (mergeable(node)) {
        let j = i + 1;
        while (
          j < nodes.length &&
          mergeable(nodes[j]) &&
          nodes[j].service_name === node.service_name &&
          nodes[j].operation_name === node.operation_name
        ) {
          j++;
        }
        const run = nodes.slice(i, j);
        const key = `merge:${node.span_id}`;
        if (run.length >= MERGE_THRESHOLD && !expandedMerges.has(key)) {
          let start = Infinity;
          let end = -Infinity;
          for (const member of run) {
            seen.add(member.span_id);
            const t = nodeInterval(member);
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
        i = j;
        continue;
      }
      if (!seen.has(node.span_id)) {
        seen.add(node.span_id);
        pushSingle(node, depth);
        if (!collapsed.has(node.span_id)) emit(sortedChildren(node), depth + 1);
      }
      i++;
    }
  };

  emit(roots, 0);
  return rows;
}

/** Ids from the root down to the direct parent of the span. Empty for roots and unknown ids. */
export function ancestorsOf(spanId: string, roots: SpanNode[]): string[] {
  const path: string[] = [];
  const seen = new Set<string>();
  const find = (nodes: SpanNode[]): boolean => {
    for (const node of nodes) {
      if (seen.has(node.span_id)) continue;
      seen.add(node.span_id);
      if (node.span_id === spanId) return true;
      path.push(node.span_id);
      if (find(node.children)) return true;
      path.pop();
    }
    return false;
  };
  return find(roots) ? path : [];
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
