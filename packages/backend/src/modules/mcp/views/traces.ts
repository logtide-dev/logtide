import type { SpanRecord } from '../../traces/service.js';
import type { SpanAggregateBody } from '../../traces/span-service.js';

/** Largest JSON text of one span's attributes (or events) an MCP tool returns. */
export const MAX_SPAN_ATTRIBUTES_JSON_CHARS = 2000;
/** Longest service, operation or status text and group value an MCP tool returns. */
export const MAX_SPAN_TEXT_CHARS = 500;
/** Keys listed in place of an oversized attributes object. */
const MAX_TRUNCATED_KEYS = 100;
/** Events and links kept on a span of get_trace. */
const MAX_SPAN_EVENTS = 20;

const iso = (v: Date | string | null | undefined): string | null => (v == null ? null : new Date(v).toISOString());

function text(v: string | null | undefined): string | null {
  if (v == null) return null;
  return v.length > MAX_SPAN_TEXT_CHARS ? `${v.slice(0, MAX_SPAN_TEXT_CHARS)}...` : v;
}

/** The value as stored, or its key list when its JSON is over the limit. */
export function capJson(value: Record<string, unknown> | null): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (JSON.stringify(value).length <= MAX_SPAN_ATTRIBUTES_JSON_CHARS) return value;
  return { _truncated: true, keys: Object.keys(value).slice(0, MAX_TRUNCATED_KEYS).map((k) => text(k) as string) };
}

function capList(value: Array<Record<string, unknown>> | null): Array<Record<string, unknown>> | { _truncated: true; count: number } | null {
  if (value === null || value === undefined) return null;
  const kept = value.slice(0, MAX_SPAN_EVENTS);
  if (JSON.stringify(kept).length <= MAX_SPAN_ATTRIBUTES_JSON_CHARS) return kept;
  return { _truncated: true, count: value.length };
}

export interface ViewSpan {
  span_id: string;
  trace_id: string;
  parent_span_id: string | null;
  service_name: string;
  operation_name: string;
  start_time: string | null;
  end_time: string | null;
  duration_ms: number;
  kind: string | null;
  status_code: string | null;
  status_message: string | null;
  attributes: Record<string, unknown> | null;
  resource_attributes: Record<string, unknown> | null;
  scope_name: string | null;
  scope_version: string | null;
  events?: ReturnType<typeof capList>;
  links?: ReturnType<typeof capList>;
}

type SpanInput = Omit<SpanRecord, 'events' | 'links'> & Partial<Pick<SpanRecord, 'events' | 'links'>>;

/**
 * One span as an MCP tool returns it: an allowlist of the REST fields (snake
 * case), texts shortened and attributes capped. Attribute values are
 * untrusted text from the instrumented application. `detail` keeps capped
 * events and links (get_trace); without it they are absent.
 */
export function viewSpan(s: SpanInput, opts: { detail?: boolean } = {}): ViewSpan {
  const out: ViewSpan = {
    span_id: s.span_id,
    trace_id: s.trace_id,
    parent_span_id: s.parent_span_id ?? null,
    service_name: text(s.service_name) as string,
    operation_name: text(s.operation_name) as string,
    start_time: iso(s.start_time),
    end_time: iso(s.end_time),
    duration_ms: s.duration_ms,
    kind: s.kind ?? null,
    status_code: s.status_code ?? null,
    status_message: text(s.status_message),
    attributes: capJson(s.attributes ?? null),
    resource_attributes: capJson(s.resource_attributes ?? null),
    scope_name: text(s.scope_name),
    scope_version: text(s.scope_version),
  };
  if (opts.detail) {
    out.events = capList(s.events ?? null);
    out.links = capList(s.links ?? null);
  }
  return out;
}

/** Aggregate groups of aggregate_spans: numbers as computed, group values shortened. */
export function viewSpanAggregate(r: SpanAggregateBody) {
  return {
    groups: r.groups.map((g) => ({
      values: g.values.map((v) => (v === null ? null : (text(v) as string))),
      count: g.count,
      errorCount: g.errorCount,
      errorRate: g.errorRate,
      avgMs: g.avgMs,
      p50Ms: g.p50Ms,
      p95Ms: g.p95Ms,
      p99Ms: g.p99Ms,
      sumMs: g.sumMs,
    })),
    totalGroups: r.totalGroups,
    percentiles: r.percentiles,
  };
}
