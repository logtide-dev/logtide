import { buildSpanTree, criticalPath, serviceShares, spanTimings } from '@logtide/shared';
import type { SpanRecord } from '../../traces/service.js';
import type { SpanAggregateBody } from '../../traces/span-service.js';
import type { ConversationTurnsBody } from '../../traces/conversation-service.js';
import type { Cost } from '../../ai-prices/cost.js';

/** Largest JSON text of one span's attributes (or events) an MCP tool returns. */
export const MAX_SPAN_ATTRIBUTES_JSON_CHARS = 2000;
/** Longest service, operation or status text and group value an MCP tool returns. */
export const MAX_SPAN_TEXT_CHARS = 500;
/** Keys listed at most in place of an oversized attributes object. */
const MAX_TRUNCATED_KEYS = 100;
/** Attributes, events and links one get_trace answer returns, as JSON text over all its spans. */
export const MAX_TRACE_DETAIL_JSON_CHARS = 200_000;
/** Events and links kept on a span of get_trace. */
const MAX_SPAN_EVENTS = 20;

const iso = (v: Date | string | null | undefined): string | null => (v == null ? null : new Date(v).toISOString());

function text(v: string | null | undefined): string | null {
  if (v == null) return null;
  return v.length > MAX_SPAN_TEXT_CHARS ? `${v.slice(0, MAX_SPAN_TEXT_CHARS)}...` : v;
}

/**
 * The value as stored, or its first keys when its JSON is over the limit: as
 * many as fit the same limit, `moreKeys` counting the ones left out.
 */
export function capJson(value: Record<string, unknown> | null): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (JSON.stringify(value).length <= MAX_SPAN_ATTRIBUTES_JSON_CHARS) return value;
  const all = Object.keys(value);
  const keys: string[] = [];
  // Room for the wrapper around the keys.
  let left = MAX_SPAN_ATTRIBUTES_JSON_CHARS - 60;
  for (const key of all.slice(0, MAX_TRUNCATED_KEYS)) {
    const shown = text(key) as string;
    left -= JSON.stringify(shown).length + 1;
    if (left < 0) break;
    keys.push(shown);
  }
  const moreKeys = all.length - keys.length;
  return { _truncated: true, keys, ...(moreKeys > 0 ? { moreKeys } : {}) };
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
  /** Set when attributes, events and links were left out (viewSpans). */
  detailsOmitted?: true;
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

/**
 * The spans of get_trace with their details, up to MAX_TRACE_DETAIL_JSON_CHARS
 * of details in all. From the span that passes it on, attributes, events and
 * links are null and the span is flagged; `omitted` counts those spans.
 */
export function viewSpans(spans: SpanInput[]): { spans: ViewSpan[]; omitted: number } {
  let used = 0;
  let omitted = 0;
  const out = spans.map((s) => {
    const view = viewSpan(s, { detail: true });
    if (used <= MAX_TRACE_DETAIL_JSON_CHARS) {
      used += JSON.stringify([view.attributes, view.resource_attributes, view.events, view.links]).length;
      if (used <= MAX_TRACE_DETAIL_JSON_CHARS) return view;
    }
    omitted++;
    return { ...view, attributes: null, resource_attributes: null, events: null, links: null, detailsOmitted: true as const };
  });
  return { spans: out, omitted };
}

/** Aggregate groups of aggregate_spans: counts as whole numbers, the rest as computed, group values shortened. */
export function viewSpanAggregate(r: SpanAggregateBody) {
  return {
    groups: r.groups.map((g) => ({
      values: g.values.map((v) => (v === null ? null : (text(v) as string))),
      count: Math.round(g.count),
      stored: g.stored,
      estimated: g.estimated,
      errorCount: Math.round(g.errorCount),
      errorRate: g.errorRate,
      avgMs: g.avgMs,
      p50Ms: g.p50Ms,
      p95Ms: g.p95Ms,
      p99Ms: g.p99Ms,
      sumMs: g.sumMs,
    })),
    totalGroups: r.totalGroups,
    percentiles: r.percentiles,
    estimated: r.estimated,
  };
}

/** Longest question or answer of a turn an MCP tool returns. */
export const MAX_CONVERSATION_TEXT_CHARS = 2000;

function turnText(v: string | null, alreadyCut: boolean): { text: string | null; truncated: boolean } {
  if (v === null) return { text: null, truncated: alreadyCut };
  if (v.length <= MAX_CONVERSATION_TEXT_CHARS) return { text: v, truncated: alreadyCut };
  const code = v.charCodeAt(MAX_CONVERSATION_TEXT_CHARS - 1);
  return { text: v.slice(0, code >= 0xd800 && code <= 0xdbff ? MAX_CONVERSATION_TEXT_CHARS - 1 : MAX_CONVERSATION_TEXT_CHARS), truncated: true };
}

/** A cost with its model names shortened like every other name from the application. */
export function viewCost(cost: Cost | null): Cost | null {
  return cost && { ...cost, missingModels: cost.missingModels.map((m) => text(m) as string) };
}

/**
 * A conversation of get_conversation: an allowlist of the REST fields, texts
 * shortened. Questions and answers, tool and model names are untrusted text
 * from the instrumented application. `traceIds` is left out: the turns are
 * paged with offset.
 */
export function viewConversation(r: ConversationTurnsBody) {
  return {
    id: text(r.id) as string,
    total: r.total,
    summary: {
      turns: r.summary.turns,
      calls: r.summary.calls,
      inputTokens: r.summary.inputTokens,
      outputTokens: r.summary.outputTokens,
      errors: r.summary.errors,
      firstAt: r.summary.firstAt,
      lastAt: r.summary.lastAt,
      sampled: r.summary.sampled,
      cost: viewCost(r.summary.cost),
    },
    turns: r.turns.map((t) => {
      const question = turnText(t.question, t.questionTruncated);
      const answer = turnText(t.answer, t.answerTruncated);
      return {
        index: t.index,
        traceId: t.traceId,
        startedAt: t.startedAt,
        durationMs: t.durationMs,
        service: text(t.service) as string,
        operation: text(t.operation) as string,
        calls: t.calls,
        inputTokens: t.inputTokens,
        outputTokens: t.outputTokens,
        errors: t.errors,
        models: t.models.map((m) => text(m) as string),
        tools: t.tools.map((tool) => ({ name: text(tool.name) as string, durationMs: tool.durationMs, error: tool.error })),
        question: question.text,
        answer: answer.text,
        questionTruncated: question.truncated,
        answerTruncated: answer.truncated,
        spanId: t.spanId,
        sampled: t.sampled,
        cost: viewCost(t.cost),
      };
    }),
  };
}

const MAX_SUMMARY_ERROR_SPANS = 20;
const MAX_SLOWEST_SELF = 10;
const MAX_CRITICAL_PATH_SPANS = 50;

export interface TraceSummary {
  /** How many spans the summary was computed from. */
  spansCovered: number;
  services: Array<{ service: string; selfMs: number; percent: number }>;
  errorSpans: ViewSpan[];
  slowestBySelfTime: Array<{ span_id: string; service: string; operation: string; selfMs: number; durationMs: number }>;
  criticalPath: {
    totalMs: number;
    spans: Array<{ span_id: string; service: string; operation: string; timeMs: number }>;
  };
}

/**
 * Where a trace spent its time, from all its spans: self time per
 * service, the error spans, the spans with the most self time and the critical
 * path (the same analysis the trace page shows).
 */
export function summarizeTrace(spans: SpanRecord[]): TraceSummary {
  const roots = buildSpanTree(spans);
  const timings = spanTimings(roots);
  const path = criticalPath(roots, timings);
  const byId = new Map(spans.map((s) => [s.span_id, s]));

  const slowestBySelfTime = [...timings.entries()]
    .filter(([id]) => byId.has(id))
    .sort((a, b) => b[1].self - a[1].self || a[1].start - b[1].start)
    .slice(0, MAX_SLOWEST_SELF)
    .map(([id, t]) => {
      const s = byId.get(id)!;
      return {
        span_id: id,
        service: text(s.service_name) as string,
        operation: text(s.operation_name) as string,
        selfMs: t.self,
        durationMs: s.duration_ms,
      };
    });

  const critical = [...path.time.entries()]
    .filter(([id]) => byId.has(id))
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_CRITICAL_PATH_SPANS)
    .map(([id, timeMs]) => ({ id, timeMs, start: timings.get(id)?.start ?? 0 }))
    .sort((a, b) => a.start - b.start)
    .map(({ id, timeMs }) => {
      const s = byId.get(id)!;
      return { span_id: id, service: text(s.service_name) as string, operation: text(s.operation_name) as string, timeMs };
    });

  let totalMs = 0;
  for (const ms of path.time.values()) totalMs += ms;

  return {
    spansCovered: spans.length,
    services: serviceShares(roots, timings).map((s) => ({
      service: text(s.service) as string,
      selfMs: s.selfMs,
      percent: s.percent,
    })),
    errorSpans: spans.filter((s) => s.status_code === 'ERROR').slice(0, MAX_SUMMARY_ERROR_SPANS).map((s) => viewSpan(s)),
    slowestBySelfTime,
    criticalPath: { totalMs, spans: critical },
  };
}
