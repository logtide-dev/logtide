import { markPartialDay } from '../../utils/date-range.js';
import { startOfUtcDay } from '../../utils/time-buckets.js';
import { planDays } from '../../utils/day-plan.js';
import { pool } from '../../database/connection.js';
import { reservoir } from '../../database/reservoir.js';
import { projectsService } from '../projects/service.js';
import { recordSpanIngestion, recordSpansSampledOut, metering } from '../metering/index.js';
import { piiMaskingService } from '../pii-masking/service.js';
import { createSkewTracker } from '../ingestion/skew.js';
import { afterWrite, asIngestError, recordNotStored, writeToStorage } from '../ingestion/storage-write.js';
import { storableBatch } from '../ingestion/storable.js';
import { aggregateTraces, type TransformedSpan, type AggregatedTrace } from '../otlp/trace-transformer.js';
import { decideSpan } from './trace-sampling.js';
import { estimatedFlag, isEstimated } from './estimated.js';
import { QueryTimeoutError } from '@logtide/reservoir';
import type {
  SpanRecord as ReservoirSpanRecord,
  TraceRecord as ReservoirTraceRecord,
  TraceFacets,
} from '@logtide/reservoir';
import type { MetadataFilter, NumericComparison } from '@logtide/shared';
import { foldVolumeDays, planTraceVolume, zeroFillVolume, TRACE_VOLUME_MAX_BUCKETS, type TraceVolumePoint } from './volume.js';

/** Above this many matching traces the p95 of a filtered list is not computed. */
const FILTERED_P95_MAX_TRACES = 1_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const STATS_P95_OPERATION_LIMIT = 100;

export interface TraceListQuery {
  projectId: string | string[];
  service?: string | string[];
  /** Root service of the trace, any of a list. Never an empty list: leave it out. */
  rootService?: string | string[];
  /** Traces with a span of one of these services, whatever their root. */
  touches?: string | string[];
  /** Root operation, exact match. */
  operationExact?: string;
  error?: boolean;
  from?: Date;
  to?: Date;
  minDurationMs?: number;
  maxDurationMs?: number;
  operation?: string;
  attributeFilters?: MetadataFilter[];
  durationComparisons?: NumericComparison[];
  spanCountComparisons?: NumericComparison[];
  sortBy?: 'start_time' | 'duration';
  sortOrder?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
  /** Do not count the matching traces: the result then has no `total`. For callers that read only the rows. */
  skipTotal?: boolean;
}

/** Filters of the facets and volume queries: the list filters without sort and paging. */
export type TraceScopeQuery = Omit<TraceListQuery, 'sortBy' | 'sortOrder' | 'limit' | 'offset' | 'skipTotal'>;

export interface TraceFacetsQuery extends TraceScopeQuery {
  limit?: number;
}

export interface TraceVolumeQuery extends Omit<TraceScopeQuery, 'from' | 'to'> {
  /** Daily buckets by the days of this zone; UTC days without it. */
  timeZone?: string;
  from: Date;
  to: Date;
}

export interface OperationRow {
  service: string;
  operation: string;
  count: number;
  errorCount: number;
  errorRate: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  throughputPerMin: number;
  /** Present when the counts and rates include sampled spans. */
  estimated?: true;
}

export interface LatencyHistogramData {
  bounds: number[];
  counts: number[];
  /** Present when the counts include sampled spans. */
  estimated?: true;
}

/**
 * Linear interpolation of a percentile inside the histogram bucket that
 * crosses it. Buckets are upper-inclusive: counts[i] holds
 * bounds[i - 1] < duration <= bounds[i], the last one is open ended and is
 * pinned to its lower bound. Returns 0 for an empty histogram.
 */
export function percentileFromHistogram(h: LatencyHistogramData, percentile: number): number {
  const total = h.counts.reduce((sum, c) => sum + c, 0);
  if (total <= 0) return 0;
  const target = total * percentile;
  let cumulative = 0;
  for (let i = 0; i < h.counts.length; i++) {
    const count = h.counts[i];
    if (count <= 0) continue;
    if (cumulative + count >= target) {
      const lo = i === 0 ? 0 : h.bounds[i - 1];
      if (i >= h.bounds.length) return lo;
      const hi = h.bounds[i];
      const fraction = (target - cumulative) / count;
      return Math.round((lo + fraction * (hi - lo)) * 100) / 100;
    }
    cumulative += count;
  }
  return h.bounds[h.bounds.length - 1] ?? 0;
}

/** Result of TracesService.ingestSpans. */
export interface IngestSpansOutcome {
  /** Spans written by the storage engine. */
  stored: number;
  /** Spans dropped before storage because PII masking failed (fail-closed). */
  maskingDropped: number;
  /** Spans that cannot be stored, or were not while the others were: rejected. */
  storageRejected: number;
  /** Of those, the ones whose time and id are taken by a span of another project. */
  idTaken: number;
  /** Spans left out by the trace sampling rate: accepted, not rejected. */
  sampledOut: number;
}

export interface IngestSpansOptions {
  /** Percent of the traces to store (the project setting), 100 when left out. */
  traceSampleRate?: number;
  /**
   * Runs once, after sampling, when at least one span is going to be stored;
   * a throw stops the request before anything is masked, stored or counted.
   */
  beforeStore?: () => Promise<void>;
}

/**
 * Applies the sampling rate: the spans to store with the weight of each, null
 * when every span counts as one. A request at 100 percent without upstream
 * sampling (no `ot` tracestate entry) gets its own array back.
 */
function sampleSpans(spans: TransformedSpan[], percent: number): { kept: TransformedSpan[]; weights: number[] | null } {
  if (percent === 100 && !spans.some((s) => s.trace_state !== undefined && s.trace_state.includes('ot='))) {
    return { kept: spans, weights: null };
  }
  const kept: TransformedSpan[] = [];
  const weights: number[] = [];
  for (const span of spans) {
    const decision = decideSpan({ traceId: span.trace_id, traceState: span.trace_state }, percent);
    if (!decision.keep) continue;
    kept.push(span);
    weights.push(decision.weight);
  }
  return { kept, weights };
}

export interface TraceListResult {
  traces: TraceRecord[];
  total: number;
}

/** A list read with `skipTotal`: the rows only, `total` not computed (absent, never zero). */
export interface TraceListResultWithoutTotal {
  traces: TraceRecord[];
  total?: undefined;
}

export interface TraceRecord {
  trace_id: string;
  /** The project of the root (or earliest) part when the trace spans several projects. */
  project_id: string;
  service_name: string;
  root_service_name: string | null;
  root_operation_name: string | null;
  start_time: Date;
  end_time: Date;
  duration_ms: number;
  span_count: number;
  error: boolean;
}

export interface SpanRecord {
  span_id: string;
  trace_id: string;
  /** The project the span was sent to: a trace can span several projects of an organization. */
  project_id: string;
  /** Set by the trace detail lookup, which reads every project of the organization. */
  project_name?: string;
  parent_span_id: string | null;
  service_name: string;
  operation_name: string;
  start_time: Date;
  end_time: Date;
  duration_ms: number;
  kind: string | null;
  status_code: string | null;
  status_message: string | null;
  attributes: Record<string, unknown> | null;
  events: Array<Record<string, unknown>> | null;
  links: Array<Record<string, unknown>> | null;
  resource_attributes: Record<string, unknown> | null;
  scope_name: string | null;
  scope_version: string | null;
}

// Service map enriched types. Call counts are whole numbers: sums of sample weights are rounded.
export interface ServiceHealthStats {
  service_name: string;
  total_calls: number;
  total_errors: number;
  error_rate: number;
  avg_latency_ms: number;
  p95_latency_ms: number | null;
  estimated?: true;
}

export interface EnrichedServiceDependencyNode {
  id: string;
  name: string;
  callCount: number;
  errorRate: number;
  avgLatencyMs: number;
  p95LatencyMs: number | null;
  totalCalls: number;
  /** Present when the calls and error rate include sampled spans. */
  estimated?: true;
}

export interface EnrichedServiceDependencyEdge {
  source: string;
  target: string;
  callCount: number;
  type: 'span' | 'log_correlation';
  /** Present when the calls include sampled spans. */
  estimated?: true;
}

export interface EnrichedServiceDependencies {
  nodes: EnrichedServiceDependencyNode[];
  edges: EnrichedServiceDependencyEdge[];
}

interface LogCoOccurrenceRow {
  source_service: string;
  target_service: string;
  co_occurrence_count: number;
}

export class TracesService {
  /** Throws StorageUnavailableError when the whole batch has to be sent again. */
  async ingestSpans(
    spans: TransformedSpan[],
    traces: Map<string, AggregatedTrace>,
    projectId: string,
    organizationId: string,
    options: IngestSpansOptions = {}
  ): Promise<IngestSpansOutcome> {
    try {
      return await this.ingestBatch(spans, traces, projectId, organizationId, options);
    } catch (err) {
      throw asIngestError(err);
    }
  }

  private async ingestBatch(
    spans: TransformedSpan[],
    traces: Map<string, AggregatedTrace>,
    projectId: string,
    organizationId: string,
    options: IngestSpansOptions
  ): Promise<IngestSpansOutcome> {
    if (spans.length === 0) return { stored: 0, maskingDropped: 0, storageRejected: 0, idTaken: 0, sampledOut: 0 };

    // Sampling comes first: a span it drops costs no masking, quota or
    // metering and is in no trace summary, which are rebuilt without it.
    const sampled = sampleSpans(spans, options.traceSampleRate ?? 100);
    const sampledOut = spans.length - sampled.kept.length;
    if (sampled.kept.length === 0) {
      recordSpansSampledOut({ spanCount: sampledOut, organizationId, projectId });
      // The project sends: the health check must not call it silent. Without a
      // stored trace it still has none to show.
      projectsService.markHasData(projectId, 'traces', { onlyIfSet: true }).catch(() => {});
      return { stored: 0, maskingDropped: 0, storageRejected: 0, idTaken: 0, sampledOut };
    }

    await options.beforeStore?.();

    // Before masking, which walks the attributes.
    const scope = { signal: 'spans' as const, organizationId, projectId };
    const { records: kept, positions, tooDeep } = storableBatch(sampled.kept);
    const weights = sampled.weights && positions.map((i) => sampled.weights![i]);
    recordNotStored(scope, tooDeep.length, 'refused');
    if (kept.length === 0) {
      recordSpansSampledOut({ spanCount: sampledOut, organizationId, projectId });
      return { stored: 0, maskingDropped: 0, storageRejected: tooDeep.length, idTaken: 0, sampledOut };
    }
    const asSent = sampledOut === 0 && kept.every((span, i) => span === spans[i]) && kept.length === spans.length;
    let keptTraces = asSent ? traces : aggregateTraces(kept);

    const reservoirSpans: ReservoirSpanRecord[] = kept.map((span) => ({
      time: new Date(span.start_time),
      spanId: span.span_id,
      traceId: span.trace_id,
      parentSpanId: span.parent_span_id || undefined,
      organizationId,
      projectId,
      serviceName: span.service_name,
      operationName: span.operation_name,
      startTime: new Date(span.start_time),
      endTime: new Date(span.end_time),
      durationMs: span.duration_ms,
      ...(span.duration_us !== undefined ? { durationUs: span.duration_us } : {}),
      kind: span.kind || undefined,
      statusCode: span.status_code || undefined,
      statusMessage: span.status_message || undefined,
      attributes: span.attributes || undefined,
      events: span.events as Array<Record<string, unknown>> | undefined,
      links: span.links as Array<Record<string, unknown>> | undefined,
      resourceAttributes: span.resource_attributes || undefined,
      scopeName: span.scope_name || undefined,
      scopeVersion: span.scope_version || undefined,
    }));
    if (weights) {
      for (let i = 0; i < weights.length; i++) {
        if (weights[i] > 1) reservoirSpans[i].sampleWeight = weights[i];
      }
    }

    // PII masking (fail-closed): mask span attributes in place and drop any
    // span whose masking fails, so unmasked attributes (request/response bodies,
    // tokens, IPs) never reach storage. Mirrors the log ingestion path.
    const failedIdx = await piiMaskingService.maskSpanBatch(
      reservoirSpans,
      organizationId,
      projectId
    );
    let spansToStore = reservoirSpans;
    let sourceSpans = kept;
    if (failedIdx.length > 0) {
      const failedSet = new Set(failedIdx);
      spansToStore = reservoirSpans.filter((_, i) => !failedSet.has(i));
      sourceSpans = kept.filter((_, i) => !failedSet.has(i));
      console.warn(
        `[Traces] PII masking failed for ${failedIdx.length} span(s); dropped pre-storage`
      );
    }

    // Clock skew (span-metric-skew): observed on end_time, not start_time. A span
    // that STARTED 27h ago is routinely legitimate (batch jobs, long transactions,
    // long-poll), because spans are exported at end; clock skew shifts both ends
    // together, so end_time is what separates the two cases. Counted over the
    // post-masking survivors only, to match the log path's semantics of only
    // counting records that actually get written (a second loop, not folded into
    // the map above, since masking runs after it here).
    //
    // 24h is a judgement call here, not a derivation: for logs it is exactly the
    // maximum alert time_window, so past it no rule can ever match. Span alert
    // rules read windows of at most an hour on start_time, so they miss a span
    // whose clock is off by much less than that; the trace view default time
    // windows still show it. Reused for consistency.
    //
    // Accepted limitation: a collector draining a multi-day persistent queue, or an
    // offline edge agent, produces genuinely old end_time with a correct clock and
    // will be flagged the same as real skew. Same accepted equivalence class as log
    // backfill; we warn rather than reject because we cannot tell them apart.
    const spanSkewTracker = createSkewTracker(Date.now());
    for (const span of spansToStore) {
      spanSkewTracker.observe(span.endTime);
    }
    const spanSkew = spanSkewTracker.summary();

    const written = spansToStore;
    const result = await writeToStorage(
      written.length,
      scope,
      () => reservoir.ingestSpans(written)
    );
    const missing = new Set(result.unstored.map((row) => row.index));
    if (missing.size > 0) {
      // The summaries and the bill are about the spans that are there.
      sourceSpans = sourceSpans.filter((_, i) => !missing.has(i));
      keptTraces = aggregateTraces(sourceSpans);
    }

    // Fire-and-forget; feeds tracing.max_spans_monthly and telemetry.max_bytes_monthly.
    const bill = (stored: ReservoirSpanRecord[]) => {
      if (!organizationId) return;
      afterWrite('Metering', () => recordSpanIngestion({ spanCount: stored.length, organizationId, projectId, spans: stored }));
    };
    if (result.repeated) {
      // The engine stores a span once and tells which ones are new: they are
      // billed now, whatever becomes of the summaries. When the batch comes
      // again they are not new any more, so no span is left out or billed twice.
      const there = new Set(result.repeated);
      bill(written.filter((_, i) => !missing.has(i) && !there.has(i)));
    }

    // Spans that were there before: this is a batch sent again. Whether its
    // summaries were written the first time is not known, so the engine counts
    // the spans of those traces instead of adding these.
    const recount = new Set(result.repeated?.map((i) => written[i].traceId));

    // One write for every trace summary of the request (issue #309): the
    // engines merge partial summaries, so this is correct whichever request
    // carries the root span and whether or not the spans above are still in
    // the async buffer. A failure asks for the batch again: without a summary
    // the trace is in no list, while a span stored twice reads once.
    const summaries = await reservoir.upsertTraces(
      [...keptTraces.values()].map((trace) => ({
        traceId: trace.trace_id,
        organizationId,
        projectId,
        serviceName: trace.service_name,
        rootServiceName: trace.root_service_name || undefined,
        rootOperationName: trace.root_operation_name || undefined,
        startTime: new Date(trace.start_time),
        endTime: new Date(trace.end_time),
        durationMs: trace.duration_ms,
        spanCount: trace.span_count,
        error: trace.error,
        ...(recount.has(trace.trace_id) ? { recount: true } : {}),
      })),
    );
    // The spans are stored: a summary that can never be is no reason to ask for them again.
    recordNotStored({ ...scope, signal: 'traces' }, summaries?.refused ?? 0, 'refused');

    // An engine that cannot tell stores the spans of a batch sent again a
    // second time: they are billed when the whole request went through.
    if (!result.repeated) bill(missing.size > 0 ? written.filter((_, i) => !missing.has(i)) : written);
    afterWrite('Metering', () => {
      if (spanSkew && organizationId) {
        metering.record({
          type: 'ingestion.span_timestamp_skew',
          quantity: spanSkew.count,
          organizationId,
          projectId,
          metadata: { maxPastMs: spanSkew.maxPastMs, maxFutureMs: spanSkew.maxFutureMs },
        });
      }
      recordSpansSampledOut({ spanCount: sampledOut, organizationId, projectId });
    });

    // Mark the project as having traces (debounced, fire-and-forget)
    projectsService.markHasData(projectId, 'traces').catch(() => {});

    return {
      stored: result.ingested,
      maskingDropped: failedIdx.length,
      storageRejected: tooDeep.length + result.unstored.length,
      idTaken: result.unstored.filter((row) => row.reason === 'id_taken').length,
      sampledOut,
    };
  }

  listTraces(query: TraceListQuery & { skipTotal: true }): Promise<TraceListResultWithoutTotal>;
  listTraces(query: TraceListQuery & { skipTotal?: false }): Promise<TraceListResult>;
  async listTraces(query: TraceListQuery): Promise<TraceListResult | TraceListResultWithoutTotal> {
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const result = await reservoir.queryTraces({
      ...this.scopeParams(query),
      from: query.from || thirtyDaysAgo,
      to: query.to || now,
      sortBy: query.sortBy,
      sortOrder: query.sortOrder,
      limit: query.limit || 50,
      offset: query.offset || 0,
      ...(query.skipTotal ? { skipTotal: true as const } : {}),
    });

    if (result.total === undefined) return { traces: result.traces.map(toTraceRecord) };
    return {
      traces: result.traces.map(toTraceRecord),
      total: result.total,
    };
  }

  /** Filter fields every trace query takes, in the reservoir's names. */
  private scopeParams(query: TraceScopeQuery) {
    return {
      projectId: query.projectId,
      serviceName: query.service || undefined,
      rootServiceName: query.rootService && query.rootService.length > 0 ? query.rootService : undefined,
      spanServiceName: query.touches && query.touches.length > 0 ? query.touches : undefined,
      operationExact: query.operationExact || undefined,
      error: query.error,
      minDurationMs: query.minDurationMs,
      maxDurationMs: query.maxDurationMs,
      operation: query.operation || undefined,
      attributeFilters:
        query.attributeFilters && query.attributeFilters.length > 0 ? query.attributeFilters : undefined,
      durationComparisons: query.durationComparisons,
      spanCountComparisons: query.spanCountComparisons,
    };
  }

  /**
   * Totals of exactly the traces the list shows for these filters. The p95 is
   * of their durations (not of entry spans, as in getStats), read as the trace
   * at that rank; null above FILTERED_P95_MAX_TRACES or when it takes too long.
   */
  async getFilteredStats(query: TraceScopeQuery & { from: Date; to: Date }) {
    const scope = { ...this.scopeParams(query), from: query.from, to: query.to };
    const stats = await reservoir.getTraceStats(scope);
    let p95: number | null = null;
    if (stats.total > 0 && stats.total <= FILTERED_P95_MAX_TRACES) {
      try {
        const { traces } = await reservoir.queryTraces({
          ...scope,
          sortBy: 'duration',
          sortOrder: 'desc',
          // Nearest rank from the slow end.
          offset: stats.total - Math.ceil(stats.total * 0.95),
          limit: 1,
          skipTotal: true,
        });
        p95 = traces[0]?.durationMs ?? null;
      } catch (err) {
        if (!(err instanceof QueryTimeoutError)) throw err;
      }
    }
    return {
      total_traces: stats.total,
      total_spans: stats.spanCount,
      avg_duration_ms: Math.round(stats.avgDurationMs),
      max_duration_ms: stats.maxDurationMs,
      error_count: stats.errorCount,
      error_rate: stats.total > 0 ? stats.errorCount / stats.total : 0,
      p95_duration_ms: p95,
    };
  }

  /** Status, root service and root operation counts of the traces in scope. */
  async getFacets(query: TraceFacetsQuery): Promise<TraceFacets> {
    const now = new Date();
    return reservoir.getTraceFacets({
      ...this.scopeParams(query),
      from: query.from || new Date(now.getTime() - 30 * DAY_MS),
      to: query.to || now,
      limit: query.limit,
    });
  }

  /**
   * Trace counts per bucket over [from, to], zero filled. The bucket size
   * follows the window; throws a RangeError when it needs more than
   * TRACE_VOLUME_MAX_BUCKETS buckets or the range is reversed.
   */
  async getVolume(query: TraceVolumeQuery): Promise<TraceVolumePoint[]> {
    if (query.from.getTime() > query.to.getTime()) {
      throw new RangeError('from must not be after to');
    }
    const { bucketSeconds, bucketCount } = planTraceVolume(query.from, query.to);
    if (bucketCount > TRACE_VOLUME_MAX_BUCKETS) {
      throw new RangeError(
        `Range needs ${bucketCount} buckets, the most is ${TRACE_VOLUME_MAX_BUCKETS}; use a shorter range`
      );
    }

    const daily = bucketSeconds === 86_400;
    const days = daily ? planDays(query.from, query.to, query.timeZone, 'hourly') : null;

    const rows = await reservoir.getTraceVolume({
      ...this.scopeParams(query),
      from: query.from,
      to: query.to,
      bucketSeconds: days ? days.stepSeconds : bucketSeconds,
    });
    const points = days
      ? foldVolumeDays(rows, days)
      : zeroFillVolume(rows, query.from, query.to, bucketSeconds);
    if (!daily) return points;
    const firstDay = days ? days.starts[0] : startOfUtcDay(query.from).getTime();
    return markPartialDay(
      days ? points : points.map((p) => ({ ...p, dayZone: 'UTC' })),
      query.from,
      firstDay,
      (p) => Date.parse(p.time)
    );
  }

  async getOperations(params: {
    /** One project or several: a service and operation of several projects is one row. */
    projectId: string | string[];
    service?: string;
    /** Exact operation name. */
    operation?: string;
    /** Cover every span of the scope instead of the entry spans, kindless ones included. */
    allKinds?: boolean;
    from?: Date;
    to?: Date;
    limit?: number;
  }): Promise<OperationRow[]> {
    const to = params.to ?? new Date();
    const from = params.from ?? new Date(to.getTime() - DAY_MS);
    const windowMinutes = (to.getTime() - from.getTime()) / 60000;

    const stats = await reservoir.getOperationStats({
      projectId: params.projectId,
      service: params.service || undefined,
      ...(params.operation ? { operationExact: params.operation } : {}),
      ...(params.allKinds ? { kinds: 'all' as const } : {}),
      from,
      to,
      limit: params.limit,
    });

    return stats
      .map((s) => ({
        service: s.service,
        operation: s.operation,
        count: s.count,
        errorCount: s.errorCount,
        errorRate: s.count > 0 ? s.errorCount / s.count : 0,
        avgMs: s.avgMs,
        p50Ms: s.p50Ms,
        p95Ms: s.p95Ms,
        p99Ms: s.p99Ms,
        throughputPerMin: windowMinutes > 0 ? s.count / windowMinutes : 0,
        ...estimatedFlag(isEstimated(s)),
      }))
      .sort((a, b) => b.p95Ms - a.p95Ms);
  }

  async getLatencyHistogram(params: {
    projectId: string | string[];
    service?: string;
    operation?: string;
    from?: Date;
    to?: Date;
  }): Promise<LatencyHistogramData> {
    const to = params.to ?? new Date();
    const from = params.from ?? new Date(to.getTime() - DAY_MS);
    const result = await reservoir.getLatencyHistogram({
      projectId: params.projectId,
      service: params.service || undefined,
      operation: params.operation || undefined,
      from,
      to,
    });
    return { bounds: result.bounds, counts: result.counts, ...estimatedFlag(isEstimated(result)) };
  }

  /**
   * p95 over the entry spans of the window, the same population as the
   * operations table and the histogram. Never an average of percentiles.
   */
  private async getP95(
    projectId: string | string[],
    from: Date,
    to: Date,
    filter: { service?: string; operation?: string }
  ): Promise<number> {
    const rows = await reservoir.getOperationStats({
      projectId,
      service: filter.service || undefined,
      from,
      to,
      limit: STATS_P95_OPERATION_LIMIT,
    });
    if (rows.length === 0) return 0;

    const matching = filter.operation ? rows.filter((r) => r.operation === filter.operation) : rows;
    // An operation outside the busiest rows is not "no data": use the histogram.
    if (matching.length === 0 && !(filter.operation && rows.length >= STATS_P95_OPERATION_LIMIT)) return 0;
    if (matching.length === 1 && rows.length < STATS_P95_OPERATION_LIMIT) return matching[0].p95Ms;

    const histogram = await reservoir.getLatencyHistogram({
      projectId,
      service: filter.service || undefined,
      operation: filter.operation || undefined,
      from,
      to,
    });
    if (isEstimated(histogram)) {
      // The counts are weighted, a percentile is over the stored spans. No
      // group means the histogram fell back to root spans, kept as it is.
      const stored = await reservoir.aggregateSpans({
        projectId,
        serviceName: filter.service || undefined,
        operationName: filter.operation || undefined,
        kind: ['SERVER', 'CONSUMER'],
        from,
        to,
        limit: 1,
      });
      if (stored.groups.length > 0) return stored.groups[0].p95Ms;
    }
    return percentileFromHistogram(histogram, 0.95);
  }

  /** One project, or several (the trace detail reads every readable project of the organization). */
  async getTrace(traceId: string, projectId: string | string[]): Promise<TraceRecord | null> {
    const trace = await reservoir.getTraceById(traceId, projectId);
    return trace ? toTraceRecord(trace) : null;
  }

  async getTraceSpans(
    traceId: string,
    projectId: string | string[],
    opts?: { limit?: number }
  ): Promise<SpanRecord[]> {
    const spans = await reservoir.getSpansByTraceId(traceId, projectId, opts);
    return spans.map(toSpanRecord);
  }

  async getServices(projectId: string | string[], from?: Date): Promise<string[]> {
    const effectiveFrom = from || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    // Distinct service names straight from the storage engine (SELECT DISTINCT /
    // collection.distinct), so no result cap can drop services - works on all engines.
    const services = await reservoir.getTraceServices(projectId, effectiveFrom, new Date());
    return [...services].sort();
  }

  async getServiceDependencies(projectId: string | string[], from?: Date, to?: Date) {
    return reservoir.getServiceDependencies(projectId, from, to);
  }

  /**
   * Service map of one project or several: a service name is one node whatever
   * its project (calls and health added up), and calls between projects of the
   * list are edges.
   */
  async getEnrichedServiceDependencies(
    projectId: string | string[],
    from?: Date,
    to?: Date,
  ): Promise<EnrichedServiceDependencies> {
    const effectiveFrom = from || new Date(Date.now() - 24 * 60 * 60 * 1000);
    const effectiveTo = to || new Date();
    const rangeHours = (effectiveTo.getTime() - effectiveFrom.getTime()) / (1000 * 60 * 60);

    // Only include log co-occurrence for ranges <= 7 days (performance guard)
    const includeLogCorrelation = rangeHours <= 168;

    const results = await Promise.allSettled([
      reservoir.getServiceDependencies(projectId, effectiveFrom, effectiveTo),
      this.getServiceHealthStats(projectId, effectiveFrom, effectiveTo),
      includeLogCorrelation
        ? this.getLogCoOccurrenceEdges(projectId, effectiveFrom, effectiveTo)
        : Promise.resolve([]),
    ]);

    const spanDeps = results[0].status === 'fulfilled' ? results[0].value : { nodes: [], edges: [] };
    const healthStats = results[1].status === 'fulfilled' ? results[1].value : [];
    const logCoOccurrence = results[2].status === 'fulfilled' ? results[2].value : [];

    // Build health map for quick lookup
    const healthMap = new Map<string, ServiceHealthStats>(
      healthStats.map((s) => [s.service_name, s]),
    );

    // Merge nodes: start from span-based, add log-only services
    const nodeMap = new Map<string, EnrichedServiceDependencyNode>();
    // The calls of a node are the sum of its edges.
    const estimatedByEdge = new Set(spanDeps.edges.filter(isEstimated).flatMap((e) => [e.source, e.target]));

    for (const node of spanDeps.nodes) {
      const health = healthMap.get(node.name);
      nodeMap.set(node.name, {
        id: node.name,
        name: node.name,
        callCount: Math.round(node.callCount),
        errorRate: health?.error_rate ?? 0,
        avgLatencyMs: health?.avg_latency_ms ?? 0,
        p95LatencyMs: health?.p95_latency_ms ?? null,
        totalCalls: Math.round(health?.total_calls ?? node.callCount),
        ...estimatedFlag(estimatedByEdge.has(node.name) || health?.estimated === true),
      });
    }

    // Add services that appear only in log co-occurrence (no spans)
    for (const edge of logCoOccurrence) {
      for (const svcName of [edge.source_service, edge.target_service]) {
        if (!nodeMap.has(svcName)) {
          const health = healthMap.get(svcName);
          nodeMap.set(svcName, {
            id: svcName,
            name: svcName,
            callCount: 0,
            errorRate: health?.error_rate ?? 0,
            avgLatencyMs: health?.avg_latency_ms ?? 0,
            p95LatencyMs: health?.p95_latency_ms ?? null,
            totalCalls: Math.round(health?.total_calls ?? 0),
            ...estimatedFlag(health?.estimated === true),
          });
        }
      }
    }

    // Merge edges: span edges take priority, log edges fill gaps
    const edgeKey = (s: string, t: string) => `${s}-->${t}`;
    const edgeMap = new Map<string, EnrichedServiceDependencyEdge>();

    for (const edge of spanDeps.edges) {
      edgeMap.set(edgeKey(edge.source, edge.target), {
        source: edge.source,
        target: edge.target,
        callCount: Math.round(edge.callCount),
        type: 'span',
        ...estimatedFlag(isEstimated(edge)),
      });
    }

    for (const edge of logCoOccurrence) {
      const fwdKey = edgeKey(edge.source_service, edge.target_service);
      const revKey = edgeKey(edge.target_service, edge.source_service);
      if (!edgeMap.has(fwdKey) && !edgeMap.has(revKey)) {
        edgeMap.set(fwdKey, {
          source: edge.source_service,
          target: edge.target_service,
          callCount: edge.co_occurrence_count,
          type: 'log_correlation',
        });
      }
    }

    return {
      nodes: Array.from(nodeMap.values()),
      edges: Array.from(edgeMap.values()),
    };
  }

  private async getServiceHealthStats(
    projectId: string | string[],
    from: Date,
    to: Date,
  ): Promise<ServiceHealthStats[]> {
    // True window p95 computed directly from raw spans by the storage engine
    // (percentile_cont / quantile / $percentile), not a max of per-bucket p95s
    // from a continuous aggregate. Works across every reservoir engine.
    const stats = await reservoir.getServiceHealthStats(projectId, from, to);

    return stats.map((s) => ({
      service_name: s.serviceName,
      total_calls: s.totalCalls,
      total_errors: s.totalErrors,
      error_rate: s.totalCalls > 0 ? s.totalErrors / s.totalCalls : 0,
      avg_latency_ms: s.avgLatencyMs,
      p95_latency_ms: s.p95LatencyMs,
      ...estimatedFlag(isEstimated(s)),
    }));
  }

  private async getLogCoOccurrenceEdges(
    projectId: string | string[],
    from: Date,
    to: Date,
  ): Promise<LogCoOccurrenceRow[]> {
    if (reservoir.getEngineType() !== 'timescale') {
      return [];
    }

    // One project keeps the original query. Several projects: services may
    // meet across projects, so the join drops the same-project condition.
    const single = !Array.isArray(projectId) || projectId.length === 1;
    const one = Array.isArray(projectId) ? projectId[0] : projectId;
    const sql = single
      ? `SELECT
         a.service  AS source_service,
         b.service  AS target_service,
         COUNT(*)::int AS co_occurrence_count
       FROM logs a
       JOIN logs b
         ON  a.trace_id   = b.trace_id
         AND a.project_id = b.project_id
         AND a.service    < b.service
       WHERE a.project_id = $1
         AND a.trace_id   IS NOT NULL
         AND a.time >= $2
         AND a.time <= $3
         AND b.time >= $2
         AND b.time <= $3
       GROUP BY a.service, b.service
       HAVING COUNT(*) >= 2
       ORDER BY co_occurrence_count DESC
       LIMIT 500`
      : `SELECT
         a.service  AS source_service,
         b.service  AS target_service,
         COUNT(*)::int AS co_occurrence_count
       FROM logs a
       JOIN logs b
         ON  a.trace_id   = b.trace_id
         AND a.service    < b.service
       WHERE a.project_id = ANY($1)
         AND b.project_id = ANY($1)
         AND a.trace_id   IS NOT NULL
         AND a.time >= $2
         AND a.time <= $3
         AND b.time >= $2
         AND b.time <= $3
       GROUP BY a.service, b.service
       HAVING COUNT(*) >= 2
       ORDER BY co_occurrence_count DESC
       LIMIT 500`;
    const result = await pool.query<{
      source_service: string;
      target_service: string;
      co_occurrence_count: string;
    }>(sql, [single ? one : projectId, from, to]);

    return result.rows.map((r) => ({
      source_service: r.source_service,
      target_service: r.target_service,
      co_occurrence_count: Number(r.co_occurrence_count),
    }));
  }

  async getStats(
    projectId: string | string[],
    from?: Date,
    to?: Date,
    filter: { service?: string; operation?: string } = {}
  ) {
    const p95Window = {
      to: to ?? new Date(),
      from: from ?? new Date((to ?? new Date()).getTime() - 30 * DAY_MS),
    };
    // Same window as p95 so the four cards describe one population. Totals are
    // computed by the engine over every matching trace.
    const [p95_duration_ms, stats] = await Promise.all([
      this.getP95(projectId, p95Window.from, p95Window.to, filter),
      reservoir.getTraceStats({
        projectId,
        ...p95Window,
        serviceName: filter.service || undefined,
        operation: filter.operation || undefined,
      }),
    ]);
    return {
      total_traces: stats.total,
      total_spans: stats.spanCount,
      avg_duration_ms: Math.round(stats.avgDurationMs),
      max_duration_ms: stats.maxDurationMs,
      error_count: stats.errorCount,
      error_rate: stats.total > 0 ? stats.errorCount / stats.total : 0,
      p95_duration_ms,
    };
  }
}

function toTraceRecord(t: ReservoirTraceRecord): TraceRecord {
  return {
    trace_id: t.traceId,
    project_id: t.projectId,
    service_name: t.serviceName,
    root_service_name: t.rootServiceName ?? null,
    root_operation_name: t.rootOperationName ?? null,
    start_time: t.startTime,
    end_time: t.endTime,
    duration_ms: t.durationMs,
    span_count: t.spanCount,
    error: t.error,
  };
}

export function toSpanRecord(s: ReservoirSpanRecord): SpanRecord {
  return {
    span_id: s.spanId,
    trace_id: s.traceId,
    project_id: s.projectId,
    parent_span_id: s.parentSpanId ?? null,
    service_name: s.serviceName,
    operation_name: s.operationName,
    start_time: s.startTime,
    end_time: s.endTime,
    duration_ms: s.durationMs,
    kind: s.kind ?? null,
    status_code: s.statusCode ?? null,
    status_message: s.statusMessage ?? null,
    attributes: s.attributes ?? null,
    events: s.events ?? null,
    links: s.links ?? null,
    resource_attributes: s.resourceAttributes ?? null,
    scope_name: s.scopeName ?? null,
    scope_version: s.scopeVersion ?? null,
  };
}

export const tracesService = new TracesService();
