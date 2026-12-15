import type { SpanNode } from '$lib/utils/trace-tree';

export interface FlameBlock {
  id: string;
  depth: number;
  leftPct: number;
  widthPct: number;
  /** True when the block is wide enough to carry its own text. */
  label: boolean;
}

/** Blocks narrower than this are not rendered. */
export const MIN_BLOCK_PX = 2;
/** Blocks at least this wide get a text label. */
export const LABEL_MIN_PX = 60;

const intervals = new WeakMap<SpanNode, { start: number; end: number }>();

/** Start and end in ms, parsed once per node. */
function intervalOf(node: SpanNode): { start: number; end: number } {
  let cached = intervals.get(node);
  if (!cached) {
    const parsedStart = Date.parse(node.start_time);
    const start = Number.isFinite(parsedStart) ? parsedStart : 0;
    const parsedEnd = Date.parse(node.end_time);
    let end = Number.isFinite(parsedEnd) ? parsedEnd : start + (Number(node.duration_ms) || 0);
    if (end < start) end = start;
    cached = { start, end };
    intervals.set(node, cached);
  }
  return cached;
}

/**
 * Blocks of the flame graph: one per span, laid out on the shared time window.
 * `win` is in ms offsets from `traceStart`; `depthRange.end` is exclusive. Only blocks that
 * intersect the window, fall in the depth range and are at least 2px wide at `widthPx` are
 * returned, ordered by depth then start.
 */
export function flameBlocks(
  roots: SpanNode[],
  win: { from: number; to: number },
  traceStart: number,
  widthPx: number,
  depthRange: { start: number; end: number }
): FlameBlock[] {
  const span = win.to - win.from;
  if (!(span > 0) || !(widthPx > 0)) return [];

  const found: Array<FlameBlock & { start: number }> = [];
  const seen = new Set<string>();
  const go = (nodes: SpanNode[]) => {
    for (const node of nodes) {
      if (seen.has(node.span_id)) continue;
      seen.add(node.span_id);
      if (node.depth >= depthRange.end) continue;
      if (node.depth >= depthRange.start) {
        const { start, end } = intervalOf(node);
        const from = Math.max(start - traceStart, win.from);
        const to = Math.min(end - traceStart, win.to);
        if (to > from) {
          const px = ((to - from) / span) * widthPx;
          if (px >= MIN_BLOCK_PX) {
            found.push({
              id: node.span_id,
              depth: node.depth,
              leftPct: ((from - win.from) / span) * 100,
              widthPct: ((to - from) / span) * 100,
              label: px >= LABEL_MIN_PX,
              start,
            });
          }
        }
      }
      go(node.children);
    }
  };
  go(roots);

  found.sort((a, b) => a.depth - b.depth || a.start - b.start);
  return found.map(({ start: _start, ...block }) => block);
}
