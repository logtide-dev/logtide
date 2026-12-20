/**
 * Display-time clock-skew adjustment, after Jaeger's adjuster. A browser or phone clock can be minutes
 * off, so a client span starts long before the server span of the same request and the trace looks
 * minutes long. When a child of ANOTHER service lies outside its parent's interval, the child and its
 * whole subtree are shifted so it fits: centered when it is shorter than the parent, aligned to the
 * parent's start otherwise. Same-service children are never adjusted by themselves (one clock), they
 * only move with their parent. Stored data is untouched, the raw times stay on the span.
 */

export interface ClockSkewSpan {
  span_id: string;
  parent_span_id: string | null;
  service_name: string;
  start_time: string;
  end_time: string;
  kind?: string | null;
  events?: Array<Record<string, unknown>> | null;
}

export interface ClockSkewInfo {
  /** Shift applied to the span, in ms (negative moves it earlier). */
  delta_ms: number;
  raw_start_time: string;
  raw_end_time: string;
}

export type WithClockSkew<T> = T & { clock_skew?: ClockSkewInfo };

export interface ClockSkewResult<T> {
  spans: Array<WithClockSkew<T>>;
  /** Spans that were moved (including the ones that only followed their parent). */
  adjustedCount: number;
  /** Largest absolute shift, 0 without any. */
  maxDeltaMs: number;
}

/** Overflows up to this are millisecond rounding between services, not skew. */
export const SKEW_TOLERANCE_MS = 1;

interface Interval {
  start: number;
  end: number;
}

function interval(span: ClockSkewSpan): Interval | null {
  const start = Date.parse(span.start_time);
  let end = Date.parse(span.end_time);
  if (!Number.isFinite(start)) return null;
  if (!Number.isFinite(end) || end < start) end = start;
  return { start, end };
}

function shiftEvents<T extends ClockSkewSpan>(span: T, delta: number): T['events'] {
  if (!Array.isArray(span.events)) return span.events;
  return span.events.map((event) => {
    const at = typeof event?.time === 'string' ? Date.parse(event.time) : NaN;
    if (!Number.isFinite(at)) return event;
    return { ...event, time: new Date(at + delta).toISOString() };
  });
}

export function adjustClockSkew<T extends ClockSkewSpan>(spans: T[]): ClockSkewResult<T> {
  const byId = new Map<string, T>();
  for (const span of spans) byId.set(span.span_id, span);

  const children = new Map<string, T[]>();
  const roots: T[] = [];
  for (const span of spans) {
    const parent = span.parent_span_id;
    if (parent && parent !== span.span_id && byId.has(parent)) {
      const list = children.get(parent);
      if (list) list.push(span);
      else children.set(parent, [span]);
    } else {
      roots.push(span);
    }
  }

  // Offset of every span, top-down. Spans on a parent cycle are never reached and stay as they are.
  const offset = new Map<string, number>();
  const adjusted = new Map<string, Interval>();
  const stack: T[] = [];
  for (const root of roots) {
    offset.set(root.span_id, 0);
    stack.push(root);
  }
  while (stack.length > 0) {
    const parent = stack.pop()!;
    const parentOffset = offset.get(parent.span_id) ?? 0;
    const own = interval(parent);
    const parentInterval = own ? { start: own.start + parentOffset, end: own.end + parentOffset } : null;
    if (parentInterval) adjusted.set(parent.span_id, parentInterval);

    for (const child of children.get(parent.span_id) ?? []) {
      let childOffset = parentOffset;
      const raw = interval(child);
      if (
        raw &&
        parentInterval &&
        child.service_name !== parent.service_name &&
        child.kind !== 'CONSUMER'
      ) {
        const start = raw.start + parentOffset;
        const end = raw.end + parentOffset;
        const outside =
          start < parentInterval.start - SKEW_TOLERANCE_MS || end > parentInterval.end + SKEW_TOLERANCE_MS;
        if (outside) {
          const childDuration = raw.end - raw.start;
          const parentDuration = parentInterval.end - parentInterval.start;
          const target =
            childDuration < parentDuration
              ? parentInterval.start + (parentDuration - childDuration) / 2
              : parentInterval.start;
          childOffset = Math.round(target - raw.start);
        }
      }
      offset.set(child.span_id, childOffset);
      stack.push(child);
    }
  }

  let adjustedCount = 0;
  let maxDeltaMs = 0;
  const out = spans.map((span): WithClockSkew<T> => {
    const delta = offset.get(span.span_id) ?? 0;
    const raw = interval(span);
    if (delta === 0 || !raw) return span;
    adjustedCount++;
    maxDeltaMs = Math.max(maxDeltaMs, Math.abs(delta));
    return {
      ...span,
      start_time: new Date(raw.start + delta).toISOString(),
      end_time: new Date(raw.end + delta).toISOString(),
      events: shiftEvents(span, delta),
      clock_skew: { delta_ms: delta, raw_start_time: span.start_time, raw_end_time: span.end_time },
    };
  });

  return { spans: out, adjustedCount, maxDeltaMs };
}

/** "5 min earlier", "1.2 s later": how far a span was moved, for the hint. */
export function describeSkew(deltaMs: number): string {
  const abs = Math.abs(deltaMs);
  const dir = deltaMs < 0 ? 'earlier' : 'later';
  let amount: string;
  if (abs >= 3_600_000) amount = `${+(abs / 3_600_000).toFixed(1)} h`;
  else if (abs >= 60_000) amount = `${+(abs / 60_000).toFixed(1)} min`;
  else if (abs >= 1000) amount = `${+(abs / 1000).toFixed(1)} s`;
  else amount = `${Math.round(abs)} ms`;
  return `${amount} ${dir}`;
}
