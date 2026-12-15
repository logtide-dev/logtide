import type { SpanRecord } from '$lib/api/traces';
import { serviceShares, spanTimings, type SpanTiming } from './trace-analysis';
import { buildSpanTree, type SpanNode } from './trace-tree';

export const REPEAT_GROUP_THRESHOLD = 5;

export interface CompareSide {
  spanId: string;
  durationMs: number;
  selfMs: number;
  /** Start of the span (earliest member for a group) relative to the start of its trace. */
  offsetMs: number;
  error: boolean;
}

export interface CompareRow {
  /** Path of service, operation and occurrence from the root (the parent is referenced by its row number to keep deep traces cheap). */
  key: string;
  depth: number;
  service: string;
  operation: string;
  presence: 'both' | 'a' | 'b';
  a: CompareSide | null;
  b: CompareSide | null;
  group: { countA: number; countB: number; totalMsA: number; totalMsB: number } | null;
  durationDeltaMs: number | null;
  selfDeltaMs: number | null;
  statusChanged: boolean;
  changed: boolean;
}

export interface ServiceCompareRow {
  service: string;
  selfMsA: number;
  selfMsB: number;
  deltaMs: number;
}

export interface TraceComparison {
  rows: CompareRow[];
  services: ServiceCompareRow[];
  totals: {
    durationA: number;
    durationB: number;
    spansA: number;
    spansB: number;
    errorsA: number;
    errorsB: number;
  };
  sameTrace: boolean;
}

interface Entry {
  a: SpanNode[];
  b: SpanNode[];
  service: string;
  operation: string;
  segment: string;
  group: boolean;
}

interface Frame {
  entries: Entry[];
  i: number;
  depth: number;
  parent: number;
}

const ZERO_TIMING: SpanTiming = { start: 0, end: 0, duration: 0, self: 0 };

function isError(node: SpanNode): boolean {
  return node.status_code === 'ERROR';
}

/** A leaf without an error, the same rule the waterfall uses to fold repeats. */
function mergeable(node: SpanNode): boolean {
  return node.children.length === 0 && !isError(node);
}

function pairKey(node: SpanNode): string {
  return JSON.stringify([node.service_name, node.operation_name]);
}

/**
 * Pair up the children of two matched parents. Order of the result: A's children in order (a repeat
 * group sits where its first A member is), then what only B has, in B's order.
 */
function matchChildren(
  listA: SpanNode[],
  listB: SpanNode[],
  timingsA: Map<string, SpanTiming>,
  timingsB: Map<string, SpanTiming>
): Entry[] {
  const order = (list: SpanNode[], timings: Map<string, SpanTiming>) =>
    [...list].sort((x, y) => {
      const diff = (timings.get(x.span_id) ?? ZERO_TIMING).start - (timings.get(y.span_id) ?? ZERO_TIMING).start;
      if (diff !== 0) return diff;
      return x.span_id < y.span_id ? -1 : x.span_id > y.span_id ? 1 : 0;
    });
  const sa = order(listA, timingsA);
  const sb = order(listB, timingsB);

  const leaves = new Map<string, { a: SpanNode[]; b: SpanNode[] }>();
  const collect = (list: SpanNode[], side: 'a' | 'b') => {
    for (const node of list) {
      if (!mergeable(node)) continue;
      const k = pairKey(node);
      let bucket = leaves.get(k);
      if (!bucket) {
        bucket = { a: [], b: [] };
        leaves.set(k, bucket);
      }
      bucket[side].push(node);
    }
  };
  collect(sa, 'a');
  collect(sb, 'b');
  const grouped = new Set<string>();
  for (const [k, bucket] of leaves) {
    if (Math.max(bucket.a.length, bucket.b.length) >= REPEAT_GROUP_THRESHOLD) grouped.add(k);
  }

  const entries: Entry[] = [];
  const tail: Entry[] = [];
  const byOccurrence = new Map<string, Entry>();
  const groupsSeen = new Set<string>();

  const groupEntry = (node: SpanNode, k: string): Entry => ({
    a: leaves.get(k)!.a,
    b: leaves.get(k)!.b,
    service: node.service_name,
    operation: node.operation_name,
    segment: `${k}#group`,
    group: true,
  });

  const seenA = new Map<string, number>();
  for (const node of sa) {
    const k = pairKey(node);
    if (grouped.has(k) && mergeable(node)) {
      if (!groupsSeen.has(k)) {
        groupsSeen.add(k);
        entries.push(groupEntry(node, k));
      }
      continue;
    }
    const occurrence = seenA.get(k) ?? 0;
    seenA.set(k, occurrence + 1);
    const entry: Entry = {
      a: [node],
      b: [],
      service: node.service_name,
      operation: node.operation_name,
      segment: `${k}#${occurrence}`,
      group: false,
    };
    byOccurrence.set(entry.segment, entry);
    entries.push(entry);
  }

  const seenB = new Map<string, number>();
  for (const node of sb) {
    const k = pairKey(node);
    if (grouped.has(k) && mergeable(node)) {
      if (!groupsSeen.has(k)) {
        groupsSeen.add(k);
        tail.push(groupEntry(node, k));
      }
      continue;
    }
    const occurrence = seenB.get(k) ?? 0;
    seenB.set(k, occurrence + 1);
    const segment = `${k}#${occurrence}`;
    const match = byOccurrence.get(segment);
    if (match) {
      match.b = [node];
    } else {
      tail.push({ a: [], b: [node], service: node.service_name, operation: node.operation_name, segment, group: false });
    }
  }

  return entries.concat(tail);
}

function sideOf(nodes: SpanNode[], timings: Map<string, SpanTiming>, origin: number): CompareSide | null {
  if (nodes.length === 0) return null;
  let durationMs = 0;
  let selfMs = 0;
  let error = false;
  let offsetMs = Infinity;
  for (const node of nodes) {
    const t = timings.get(node.span_id) ?? ZERO_TIMING;
    offsetMs = Math.min(offsetMs, t.start - origin);
    durationMs += t.duration;
    selfMs += t.self;
    if (isError(node)) error = true;
  }
  return { spanId: nodes[0].span_id, durationMs, selfMs, offsetMs, error };
}

function traceStart(timings: Map<string, SpanTiming>): number {
  let lo = Infinity;
  for (const t of timings.values()) if (t.start < lo) lo = t.start;
  return lo === Infinity ? 0 : lo;
}

function spanExtent(timings: Map<string, SpanTiming>): number {
  let lo = Infinity;
  let hi = -Infinity;
  for (const t of timings.values()) {
    if (t.start < lo) lo = t.start;
    if (t.end > hi) hi = t.end;
  }
  return hi >= lo ? hi - lo : 0;
}

function countErrors(spans: SpanRecord[]): number {
  let n = 0;
  for (const s of spans) if (s.status_code === 'ERROR') n++;
  return n;
}

function sameIds(a: SpanRecord[], b: SpanRecord[]): boolean {
  const ids = new Set(a.map((s) => s.span_id));
  const other = new Set(b.map((s) => s.span_id));
  if (ids.size !== other.size) return false;
  for (const id of ids) if (!other.has(id)) return false;
  return true;
}

/**
 * Compare two traces: spans are matched top down by (service, operation, occurrence) among the children
 * of matched parents, with repeated leaf calls compared as one group. Iterative, and a parent cycle
 * is already cut by `buildSpanTree`.
 */
export function compareTraces(a: SpanRecord[], b: SpanRecord[]): TraceComparison {
  const rootsA = buildSpanTree(a);
  const rootsB = buildSpanTree(b);
  const timingsA = spanTimings(rootsA);
  const timingsB = spanTimings(rootsB);

  const originA = traceStart(timingsA);
  const originB = traceStart(timingsB);

  const rows: CompareRow[] = [];
  const stack: Frame[] = [{ entries: matchChildren(rootsA, rootsB, timingsA, timingsB), i: 0, depth: 0, parent: -1 }];

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.i >= frame.entries.length) {
      stack.pop();
      continue;
    }
    const entry = frame.entries[frame.i++];
    const sideA = sideOf(entry.a, timingsA, originA);
    const sideB = sideOf(entry.b, timingsB, originB);
    const presence: CompareRow['presence'] = sideA && sideB ? 'both' : sideA ? 'a' : 'b';
    const durationDeltaMs = sideA && sideB ? sideB.durationMs - sideA.durationMs : null;
    const selfDeltaMs = sideA && sideB ? sideB.selfMs - sideA.selfMs : null;
    const statusChanged = !entry.group && !!sideA && !!sideB && sideA.error !== sideB.error;
    const group = entry.group
      ? {
          countA: entry.a.length,
          countB: entry.b.length,
          totalMsA: sideA?.durationMs ?? 0,
          totalMsB: sideB?.durationMs ?? 0,
        }
      : null;

    let changed = presence !== 'both' || statusChanged || (group !== null && group.countA !== group.countB);
    if (!changed && durationDeltaMs !== null && sideA && sideB) {
      changed = Math.abs(durationDeltaMs) >= Math.max(1, 0.1 * Math.max(sideA.durationMs, sideB.durationMs));
    }

    const ordinal = rows.length;
    rows.push({
      key: `${frame.parent}/${entry.segment}`,
      depth: frame.depth,
      service: entry.service,
      operation: entry.operation,
      presence,
      a: sideA,
      b: sideB,
      group,
      durationDeltaMs,
      selfDeltaMs,
      statusChanged,
      changed,
    });

    if (!entry.group) {
      const childrenA = entry.a[0]?.children ?? [];
      const childrenB = entry.b[0]?.children ?? [];
      if (childrenA.length > 0 || childrenB.length > 0) {
        stack.push({
          entries: matchChildren(childrenA, childrenB, timingsA, timingsB),
          i: 0,
          depth: frame.depth + 1,
          parent: ordinal,
        });
      }
    }
  }

  const sharesB = new Map(serviceShares(rootsB, timingsB).map((s) => [s.service, s.selfMs]));
  const byService = new Map<string, ServiceCompareRow>();
  for (const s of serviceShares(rootsA, timingsA)) {
    byService.set(s.service, { service: s.service, selfMsA: s.selfMs, selfMsB: 0, deltaMs: 0 });
  }
  for (const [service, selfMs] of sharesB) {
    const row = byService.get(service) ?? { service, selfMsA: 0, selfMsB: 0, deltaMs: 0 };
    row.selfMsB = selfMs;
    byService.set(service, row);
  }
  const services = [...byService.values()]
    .map((r) => ({ ...r, deltaMs: r.selfMsB - r.selfMsA }))
    .sort((x, y) => Math.abs(y.deltaMs) - Math.abs(x.deltaMs) || x.service.localeCompare(y.service));

  return {
    rows,
    services,
    totals: {
      durationA: spanExtent(timingsA),
      durationB: spanExtent(timingsB),
      spansA: a.length,
      spansB: b.length,
      errorsA: countErrors(a),
      errorsB: countErrors(b),
    },
    sameTrace: sameIds(a, b),
  };
}
