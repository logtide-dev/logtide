import { viewerTimeZone } from '$lib/utils/day-buckets';
import { projectIdsParam } from '$lib/utils/scope-ids';
import { getApiBaseUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';
import { addFieldClause } from '@logtide/shared';
import { requestStreamTicket } from './stream-tickets';

export interface TraceRecord {
  trace_id: string;
  /** The project of the trace. Links and peeks use it, not the selected scope. */
  project_id?: string;
  service_name: string;
  root_service_name: string | null;
  root_operation_name: string | null;
  start_time: string;
  end_time: string;
  duration_ms: number;
  span_count: number;
  error: boolean;
}

export interface SpanRecord {
  span_id: string;
  trace_id: string;
  /** The project the span was sent to: a trace read from its detail page covers every project of the organization. */
  project_id?: string;
  /** Set by the trace detail spans lookup. */
  project_name?: string;
  parent_span_id: string | null;
  service_name: string;
  operation_name: string;
  start_time: string;
  end_time: string;
  duration_ms: number;
  kind: 'INTERNAL' | 'SERVER' | 'CLIENT' | 'PRODUCER' | 'CONSUMER' | null;
  status_code: 'UNSET' | 'OK' | 'ERROR' | null;
  status_message: string | null;
  attributes: Record<string, unknown> | null;
  events: Array<Record<string, unknown>> | null;
  links: Array<Record<string, unknown>> | null;
  resource_attributes: Record<string, unknown> | null;
  scope_name: string | null;
  scope_version: string | null;
  /** Set by the trace view when it moved the span to fit its parent (clock skew); the times above are then adjusted. */
  clock_skew?: { delta_ms: number; raw_start_time: string; raw_end_time: string };
}

export interface TracesResponse {
  traces: TraceRecord[];
  total: number;
}

export interface TraceFilters {
  projectId: string | string[];
  service?: string | string[];
  error?: boolean;
  from?: string;
  to?: string;
  minDurationMs?: number;
  maxDurationMs?: number;
  operation?: string;
  /** Root service of the trace. Arrays are sent as repeated keys, never joined. */
  rootService?: string | string[];
  /** Services the trace passes through, whatever its root; repeated keys. */
  touches?: string | string[];
  /** Root operation name, exact match. */
  operationExact?: string;
  /** Whitespace separated field clauses (log query grammar), metadata keys only. */
  attr?: string;
  sortBy?: 'start_time' | 'duration';
  sortOrder?: 'asc' | 'desc';
  /** Maximum 200. */
  limit?: number;
  offset?: number;
}

export interface TraceFacetValue {
  value: string;
  count: number;
}

export interface TraceFacets {
  status: { error: number; ok: number };
  services: TraceFacetValue[];
  operations: TraceFacetValue[];
}

export interface TraceVolumeBucket {
  /** Daily buckets only: the zone whose day this is. */
  dayZone?: string;
  /** The first day, when the range starts inside it. */
  partial?: true;
  time: string;
  total: number;
  errors: number;
}

export interface TraceStats {
  total_traces: number;
  total_spans: number;
  avg_duration_ms: number;
  max_duration_ms: number;
  /** Approximate, from latency buckets when several operations are in scope. */
  p95_duration_ms: number;
  error_count: number;
  error_rate: number;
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
  /** Counts, error rate and throughput are scaled up from sampled spans. Absent when not. */
  estimated?: boolean;
}

export interface LatencyHistogram {
  bounds: number[];
  counts: number[];
  /** The counts are scaled up from sampled spans. Absent when not. */
  estimated?: boolean;
}

export interface TraceErrorGroup {
  errorGroupId: string;
  status: 'open' | 'resolved' | 'ignored';
  exceptionType: string;
  exceptionMessage: string | null;
  projectId: string;
  logId: string;
  spanId: string | null;
  occurredAt: string;
}

export interface SpanLog {
  time: string;
  level: string;
  service: string;
  message: string;
  metadata?: Record<string, unknown>;
}

export interface ServiceDependencyNode {
  id: string;
  name: string;
  callCount: number;
  /** True when sampling made the numbers estimates. */
  estimated?: boolean;
}

export interface ServiceDependencyEdge {
  source: string;
  target: string;
  callCount: number;
  estimated?: boolean;
}

export interface ServiceDependencies {
  nodes: ServiceDependencyNode[];
  edges: ServiceDependencyEdge[];
}

// Enriched types for the service map page
export interface EnrichedServiceDependencyNode {
  id: string;
  name: string;
  callCount: number;
  errorRate: number;
  avgLatencyMs: number;
  p95LatencyMs: number | null;
  totalCalls: number;
  estimated?: boolean;
}

export interface EnrichedServiceDependencyEdge {
  source: string;
  target: string;
  callCount: number;
  type: 'span' | 'log_correlation';
  estimated?: boolean;
}

export interface EnrichedServiceDependencies {
  nodes: EnrichedServiceDependencyNode[];
  edges: EnrichedServiceDependencyEdge[];
}


// ---- Span analytics (GET /api/v1/spans*) ----

export type SpanGroupBy = 'service' | 'operation' | 'kind' | 'status' | `attr:${string}`;
export type SpanOrderBy = 'count' | 'errorCount' | 'errorRate' | 'avgMs' | 'p50Ms' | 'p95Ms' | 'p99Ms' | 'sumMs';

export interface SpanFilters {
  /** One project or the selected list (sent comma-joined). */
  projectId: string | string[];
  from: string;
  to: string;
  /** Arrays are sent as repeated keys, never joined on commas. */
  service?: string | string[];
  operation?: string;
  kind?: string[];
  status?: Array<'UNSET' | 'OK' | 'ERROR'>;
  /** Whitespace separated field clauses (log query grammar). */
  attr?: string;
  minDurationMs?: number;
  maxDurationMs?: number;
}

export interface SpanListFilters extends SpanFilters {
  sortBy?: 'start_time' | 'duration';
  sortOrder?: 'asc' | 'desc';
  /** 1 to 200. */
  limit?: number;
  offset?: number;
}

export type SpanListItem = Omit<SpanRecord, 'events' | 'links'>;

export interface SpanAggregateParams extends SpanFilters {
  groupBy?: SpanGroupBy[];
  orderBy?: SpanOrderBy;
  limit?: number;
  series?: boolean;
}

export interface SpanAggregatePoint {
  time: string;
  count: number;
  errorCount: number;
  errorRate: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

export interface SpanAggregateGroup {
  /** One value per group-by dimension; `null` is the group of spans that do not carry the attribute. */
  values: Array<string | null>;
  count: number;
  errorCount: number;
  errorRate: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  sumMs: number;
  /** Spans stored behind this group; `count` is the estimate when `estimated`. Absent on an older server. */
  stored?: number;
  estimated?: boolean;
  series?: SpanAggregatePoint[];
}

export interface SpanAggregateResponse {
  groups: SpanAggregateGroup[];
  totalGroups: number;
  percentiles: 'exact' | 'approximate';
  bucketSeconds: number | null;
  estimated?: boolean;
}

export interface SpanHeatmapResponse {
  bounds: number[];
  cells: Array<{ time: string; bucket: number; count: number; errorCount: number }>;
  bucketSeconds: number;
  estimated?: boolean;
  /** Daily columns only: the zone whose days they are. */
  dayZone?: string;
  /** Starts of those days when they are not UTC days. */
  starts?: string[];
}

export interface SpanAttributeKey {
  key: string;
  source: 'span' | 'resource';
  count: number;
}

export interface SpanRankResponse {
  below: number;
  equal: number;
  total: number;
}

/** The cost of model calls and embeddings. */
export interface Cost {
  /** Null when nothing could be priced. */
  usd: number | null;
  /** The real cost is higher than `usd`. */
  partial: boolean;
  missingModels: string[];
  unpricedTokens: boolean;
  missingUsage: boolean;
  /** Turns that were sampled out are not counted. */
  sampled: boolean;
  /** Calls reported more cached tokens than input. */
  cacheOutsideInput: boolean;
}

export type ConversationSortBy = 'lastAt' | 'turns' | 'calls' | 'tokens' | 'errors';

interface ConversationCounts {
  turns: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  errors: number;
  firstAt: string;
  lastAt: string;
  /** The project samples its traces: some turns were never stored. */
  sampled: boolean;
}

export interface ConversationRow extends ConversationCounts {
  id: string;
  /** Start of the first user message; null when none was recorded. */
  preview: string | null;
  /** Every project the spans of the conversation are in, sorted. */
  projectIds: string[];
  /** The project of the first turn. */
  firstProjectId: string;
  /** Null when it could not be read. */
  cost: Cost | null;
}

export interface ConversationsResponse {
  conversations: ConversationRow[];
  total: number;
  /** A search that could not look at every conversation: there may be more matches. */
  totalAtLeast?: boolean;
  /** How many of the most recently active conversations had their first message searched, when not all did. */
  messagesSearched?: number;
  /** How many id matches the sort was over, when more match. */
  idMatchesCapped?: number;
}

export interface ConversationFilters {
  services: string[];
  models: string[];
  /** More services than the list holds. */
  servicesCapped?: boolean;
  /** Set when the models are those seen since then, not over the whole range. */
  modelsFrom?: string;
}

/** One trace of a conversation. */
export interface ConversationTurn {
  /** 1-based place in the conversation. */
  index: number;
  traceId: string;
  /** The project this turn's trace belongs to. */
  projectId: string;
  startedAt: string;
  durationMs: number;
  service: string;
  operation: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  errors: number;
  models: string[];
  tools: Array<{ name: string; durationMs: number; error: boolean }>;
  question: string | null;
  answer: string | null;
  questionTruncated: boolean;
  answerTruncated: boolean;
  /** The model call that gave the answer. */
  spanId: string | null;
  sampled: boolean;
  cost: Cost | null;
}

export interface ConversationTurnsResponse {
  id: string;
  total: number;
  summary: ConversationCounts & { cost: Cost | null };
  /** Every turn in order, the last 1,000 when there are more. */
  traceIds: string[];
  turns: ConversationTurn[];
}

/** A failed span query. A 504 sets `timedOut`; the message is the body's `error` when there is one. */
export class SpanQueryError extends Error {
  status: number;
  timedOut: boolean;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'SpanQueryError';
    this.status = status;
    this.timedOut = status === 504;
  }
}


export class TracesAPI {
  constructor(private getToken: () => string | null) {}

  private getHeaders(): HeadersInit {
    const token = this.getToken();
    const headers: HeadersInit = {
      'Content-Type': 'application/json',
    };

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    return headers;
  }


  private appendFilters(params: URLSearchParams, filters: Partial<TraceFilters>): void {
    if (filters.projectId !== undefined) {
      params.append('projectId', projectIdsParam(filters.projectId));
    }
    for (const key of ['service', 'rootService', 'touches'] as const) {
      const raw = filters[key];
      if (!raw) continue;
      for (const value of Array.isArray(raw) ? raw : [raw]) params.append(key, value);
    }
    if (filters.error !== undefined) params.append('error', String(filters.error));
    if (filters.from) params.append('from', filters.from);
    if (filters.to) params.append('to', filters.to);
    if (filters.minDurationMs != null) params.append('minDurationMs', filters.minDurationMs.toString());
    if (filters.maxDurationMs != null) params.append('maxDurationMs', filters.maxDurationMs.toString());
    if (filters.operation) params.append('operation', filters.operation);
    if (filters.operationExact) params.append('operationExact', filters.operationExact);
    if (filters.attr) params.append('attr', filters.attr);
    if (filters.sortBy) params.append('sortBy', filters.sortBy);
    if (filters.sortOrder) params.append('sortOrder', filters.sortOrder);
    if (filters.limit) params.append('limit', filters.limit.toString());
    if (filters.offset != null) params.append('offset', filters.offset.toString());
  }

  async getTraces(filters: TraceFilters): Promise<TracesResponse> {
    const params = new URLSearchParams();
    this.appendFilters(params, filters);

    const url = `${getApiBaseUrl()}/traces?${params.toString()}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch traces: ${response.statusText}`);
    }

    return response.json();
  }

  async getTraceFacets(
    filters: Omit<TraceFilters, 'sortBy' | 'sortOrder' | 'limit' | 'offset'> & { limit?: number }
  ): Promise<TraceFacets> {
    const params = new URLSearchParams();
    this.appendFilters(params, filters);

    const response = await fetch(`${getApiBaseUrl()}/traces/facets?${params.toString()}`, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch trace facets: ${response.statusText}`);
    }

    return response.json();
  }

  async getTraceVolume(
    filters: Omit<TraceFilters, 'sortBy' | 'sortOrder' | 'limit' | 'offset' | 'from' | 'to'> & {
      from: string;
      to: string;
    }
  ): Promise<TraceVolumeBucket[]> {
    const params = new URLSearchParams();
    this.appendFilters(params, filters);

    // Ranges long enough for daily buckets use the viewer's days.
    params.append('timezone', viewerTimeZone());

    const response = await fetch(`${getApiBaseUrl()}/traces/volume?${params.toString()}`, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch trace volume: ${response.statusText}`);
    }

    return response.json();
  }

  async getTrace(traceId: string, projectId: string): Promise<TraceRecord> {
    const params = new URLSearchParams();
    params.append('projectId', projectId);

    const url = `${getApiBaseUrl()}/traces/${traceId}?${params.toString()}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw Object.assign(new Error(`Failed to fetch trace: ${response.statusText}`), { status: response.status });
    }

    return response.json();
  }

  async getTraceSpans(
    traceId: string,
    projectId: string
  ): Promise<{ spans: SpanRecord[]; total: number }> {
    const params = new URLSearchParams();
    params.append('projectId', projectId);

    const url = `${getApiBaseUrl()}/traces/${traceId}/spans?${params.toString()}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw Object.assign(new Error(`Failed to fetch trace spans: ${response.statusText}`), { status: response.status });
    }

    const data = await response.json();
    const spans: SpanRecord[] = data.spans ?? [];
    return { spans, total: typeof data.total === 'number' ? data.total : spans.length };
  }

  async getServices(projectId: string | string[]): Promise<string[]> {
    const params = new URLSearchParams();
    params.append('projectId', projectIdsParam(projectId));

    const url = `${getApiBaseUrl()}/traces/services?${params.toString()}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch services: ${response.statusText}`);
    }

    const data = await response.json();
    return data.services;
  }

  async getStats(
    projectId: string | string[],
    from?: string,
    to?: string,
    filter: { service?: string; operation?: string } = {}
  ): Promise<TraceStats> {
    const params = new URLSearchParams();
    params.append('projectId', projectIdsParam(projectId));
    if (from) params.append('from', from);
    if (to) params.append('to', to);
    if (filter.service) params.append('service', filter.service);
    if (filter.operation) params.append('operation', filter.operation);

    const url = `${getApiBaseUrl()}/traces/stats?${params.toString()}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch trace stats: ${response.statusText}`);
    }

    return response.json();
  }

  /** Totals of exactly the traces the list shows under `filters`; the p95 is of their durations. */
  async getFilteredStats(
    filters: Omit<TraceFilters, 'sortBy' | 'sortOrder' | 'limit' | 'offset'>,
  ): Promise<Omit<TraceStats, 'p95_duration_ms'> & { p95_duration_ms: number | null }> {
    const params = new URLSearchParams();
    this.appendFilters(params, filters);
    const response = await fetch(`${getApiBaseUrl()}/traces/stats/filtered?${params.toString()}`, {
      method: 'GET',
      headers: this.getHeaders(),
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch trace stats: ${response.statusText}`);
    }
    return response.json();
  }

  async getOperations(params: {
    projectId: string | string[];
    service?: string;
    from?: string;
    to?: string;
    limit?: number;
    /** Exact operation name match. */
    operation?: string;
    /** `all` lists every span kind, not only entry spans. */
    kinds?: 'all';
  }): Promise<OperationRow[]> {
    const query = new URLSearchParams();
    query.append('projectId', projectIdsParam(params.projectId));
    if (params.service) query.append('service', params.service);
    if (params.from) query.append('from', params.from);
    if (params.to) query.append('to', params.to);
    if (params.limit) query.append('limit', params.limit.toString());
    if (params.operation) query.append('operation', params.operation);
    if (params.kinds === 'all') query.append('kinds', 'all');

    const response = await fetch(`${getApiBaseUrl()}/traces/operations?${query.toString()}`, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch operations: ${response.statusText}`);
    }

    const data = await response.json();
    return data.operations;
  }

  async getLatencyHistogram(params: {
    projectId: string | string[];
    service?: string;
    operation?: string;
    from?: string;
    to?: string;
  }): Promise<LatencyHistogram> {
    const query = new URLSearchParams();
    query.append('projectId', projectIdsParam(params.projectId));
    if (params.service) query.append('service', params.service);
    if (params.operation) query.append('operation', params.operation);
    if (params.from) query.append('from', params.from);
    if (params.to) query.append('to', params.to);

    const response = await fetch(`${getApiBaseUrl()}/traces/latency-histogram?${query.toString()}`, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch latency histogram: ${response.statusText}`);
    }

    return response.json();
  }

  /**
   * Error groups that have an event in this trace. Optional enhancement: any
   * failure (including a 404) yields an empty list so the trace page never
   * depends on it.
   */
  async getErrorGroupsByTrace(
    traceId: string,
    projectId: string,
    organizationId: string
  ): Promise<TraceErrorGroup[]> {
    try {
      const query = new URLSearchParams();
      query.append('organizationId', organizationId);
      query.append('projectId', projectId);

      const response = await fetch(
        `${getApiBaseUrl()}/error-groups/by-trace/${encodeURIComponent(traceId)}?${query.toString()}`,
        { method: 'GET', headers: this.getHeaders() }
      );
      if (!response.ok) return [];

      const data = await response.json();
      return Array.isArray(data?.groups) ? data.groups : [];
    } catch {
      return [];
    }
  }

  /**
   * Logs of one span in a time window. Own fetch on purpose: lib/api/logs.ts
   * belongs to the logs explorer; the contract is GET /logs with `q`.
   */
  async getSpanLogs(params: {
    projectId: string;
    spanId: string;
    from: string;
    to: string;
    limit?: number;
  }): Promise<SpanLog[]> {
    const query = new URLSearchParams();
    query.append('projectId', projectIdsParam(params.projectId));
    query.append('q', addFieldClause('', 'span', params.spanId, false));
    query.append('from', params.from);
    query.append('to', params.to);
    if (params.limit) query.append('limit', params.limit.toString());

    const response = await fetch(`${getApiBaseUrl()}/logs?${query.toString()}`, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch span logs: ${response.statusText}`);
    }

    const data = await response.json();
    return data.logs ?? [];
  }

  /**
   * Open an SSE stream that emits new traces as they arrive. Filters match
   * the traces query (projectId, service, error). Returns an EventSource the
   * caller is responsible for closing.
   */
  async createTracesEventSource(
    filters: Pick<
      TraceFilters,
      | 'projectId' | 'service' | 'rootService' | 'touches' | 'error' | 'minDurationMs' | 'maxDurationMs'
      | 'operation' | 'operationExact' | 'attr'
    >,
  ): Promise<EventSource> {
    // Same encoding as the list: array filters are repeated keys, never joined on commas.
    const params = new URLSearchParams();
    this.appendFilters(params, filters);
    // Use a short-lived single-use ticket instead of the session token so the
    // token never appears in the SSE URL (and thus in proxy/server logs).
    const ticket = await requestStreamTicket(this.getToken());
    params.append('ticket', ticket);
    const url = `${getApiBaseUrl()}/traces/stream?${params.toString()}`;
    // The ticket authenticates the request. No credentials: the stream answers with a wildcard origin.
    return new EventSource(url);
  }

  async getServiceMap(projectId: string | string[], from?: string, to?: string): Promise<EnrichedServiceDependencies> {
    const params = new URLSearchParams();
    params.append('projectId', projectIdsParam(projectId));
    if (from) params.append('from', from);
    if (to) params.append('to', to);

    const url = `${getApiBaseUrl()}/traces/service-map?${params.toString()}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch service map: ${response.statusText}`);
    }

    return response.json();
  }

  async getDependencies(projectId: string | string[], from?: string, to?: string): Promise<ServiceDependencies> {
    const params = new URLSearchParams();
    params.append('projectId', projectIdsParam(projectId));
    if (from) params.append('from', from);
    if (to) params.append('to', to);

    const url = `${getApiBaseUrl()}/traces/dependencies?${params.toString()}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch service dependencies: ${response.statusText}`);
    }

    return response.json();
  }

  // ---- Span analytics ----

  private appendSpanFilters(params: URLSearchParams, f: SpanFilters): void {
    params.append('projectId', projectIdsParam(f.projectId));
    params.append('from', f.from);
    params.append('to', f.to);
    if (f.service !== undefined) {
      for (const value of Array.isArray(f.service) ? f.service : [f.service]) params.append('service', value);
    }
    if (f.operation) params.append('operation', f.operation);
    for (const value of f.kind ?? []) params.append('kind', value);
    for (const value of f.status ?? []) params.append('status', value);
    if (f.attr) params.append('attr', f.attr);
    if (f.minDurationMs != null) params.append('minDurationMs', String(f.minDurationMs));
    if (f.maxDurationMs != null) params.append('maxDurationMs', String(f.maxDurationMs));
  }

  private async getSpanJson<T>(path: string, params: URLSearchParams): Promise<T> {
    const response = await fetch(`${getApiBaseUrl()}/spans${path}?${params.toString()}`, {
      method: 'GET',
      headers: this.getHeaders(),
    });
    if (!response.ok) {
      let message = `The span query failed (${response.status})`;
      try {
        const body = await response.json();
        if (typeof body?.error === 'string' && body.error !== '') message = body.error;
      } catch {
        // not JSON: keep the generic message
      }
      throw new SpanQueryError(message, response.status);
    }
    return response.json();
  }

  async searchSpans(f: SpanListFilters): Promise<{ spans: SpanListItem[]; total: number }> {
    const params = new URLSearchParams();
    this.appendSpanFilters(params, f);
    if (f.sortBy) params.append('sortBy', f.sortBy);
    if (f.sortOrder) params.append('sortOrder', f.sortOrder);
    if (f.limit != null) params.append('limit', String(f.limit));
    if (f.offset != null) params.append('offset', String(f.offset));
    const data = await this.getSpanJson<{ spans?: SpanListItem[]; total?: number }>('', params);
    const spans = data.spans ?? [];
    return { spans, total: typeof data.total === 'number' ? data.total : spans.length };
  }

  aggregateSpans(p: SpanAggregateParams): Promise<SpanAggregateResponse> {
    const params = new URLSearchParams();
    this.appendSpanFilters(params, p);
    for (const value of p.groupBy ?? []) params.append('groupBy', value);
    if (p.orderBy) params.append('orderBy', p.orderBy);
    if (p.limit != null) params.append('limit', String(p.limit));
    if (p.series) params.append('series', 'true');
    return this.getSpanJson<SpanAggregateResponse>('/aggregate', params);
  }

  getConversations(p: {
    projectId: string | string[];
    from: string;
    to: string;
    q?: string;
    hasService?: string;
    model?: string;
    hasErrors?: boolean;
    sortBy?: ConversationSortBy;
    sortOrder?: 'asc' | 'desc';
    limit?: number;
    offset?: number;
  }): Promise<ConversationsResponse> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(p)) if (value !== undefined) params.append(key, key === 'projectId' ? projectIdsParam(value as string | string[]) : String(value));
    return this.getSpanJson('/conversations', params);
  }

  getConversationFilters(p: { projectId: string | string[]; from: string; to: string }): Promise<ConversationFilters> {
    const params = new URLSearchParams({ projectId: projectIdsParam(p.projectId), from: p.from, to: p.to });
    return this.getSpanJson('/conversations/filters', params);
  }

  getConversationTurns(p: {
    projectId: string | string[];
    id: string;
    from: string;
    to: string;
    limit?: number;
    offset?: number;
  }): Promise<ConversationTurnsResponse> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(p)) if (value !== undefined) params.append(key, key === 'projectId' ? projectIdsParam(value as string | string[]) : String(value));
    return this.getSpanJson('/conversations/turns', params);
  }

  getSpanHeatmap(f: SpanFilters): Promise<SpanHeatmapResponse> {
    const params = new URLSearchParams();
    this.appendSpanFilters(params, f);
    params.append('timezone', viewerTimeZone());
    return this.getSpanJson<SpanHeatmapResponse>('/heatmap', params);
  }

  async getSpanAttributeKeys(p: {
    projectId: string | string[];
    from: string;
    to: string;
    service?: string;
    limit?: number;
  }): Promise<SpanAttributeKey[]> {
    const params = new URLSearchParams();
    params.append('projectId', projectIdsParam(p.projectId));
    params.append('from', p.from);
    params.append('to', p.to);
    if (p.service) params.append('service', p.service);
    if (p.limit != null) params.append('limit', String(p.limit));
    const data = await this.getSpanJson<{ keys?: SpanAttributeKey[] }>('/attribute-keys', params);
    return data.keys ?? [];
  }

  /** The cost of the model calls of one trace, by span id. */
  async getSpanCosts(projectId: string, traceId: string): Promise<Record<string, Cost>> {
    const params = new URLSearchParams({ projectId, traceId });
    return (await this.getSpanJson<{ costs: Record<string, Cost> }>('/costs', params)).costs;
  }

  getSpanRank(p: {
    projectId: string;
    service: string;
    operation: string;
    durationMs: number;
    from: string;
    to: string;
  }): Promise<SpanRankResponse> {
    const params = new URLSearchParams();
    params.append('projectId', p.projectId);
    params.append('service', p.service);
    params.append('operation', p.operation);
    params.append('durationMs', String(p.durationMs));
    params.append('from', p.from);
    params.append('to', p.to);
    return this.getSpanJson<SpanRankResponse>('/rank', params);
  }
}

export const tracesAPI = new TracesAPI(getAuthToken);
