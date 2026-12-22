import { getApiBaseUrl, getApiUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';
import { requestStreamTicket } from './stream-tickets';
import type { LogLevel, MetadataFilterInput } from '@logtide/shared';

/**
 * One log row as every logs endpoint returns it (list, by-id, context and the
 * live tail `logs` message all share the backend `mapApiLog` shape).
 */
export interface LogEntry {
  id?: string;
  time: string;
  projectId: string;
  service: string;
  level: LogLevel;
  message: string;
  metadata?: Record<string, unknown> | null;
  traceId?: string | null;
  spanId?: string | null;
  sessionId?: string | null;
  hostname?: string | null;
}

/** A `q` the server could not run: `position` is the 0-based character index, -1 when unknown. */
export class LogQueryError extends Error {
  readonly position: number;

  constructor(message: string, position: number) {
    super(message);
    this.name = 'LogQueryError';
    this.position = position;
  }
}

/** How far a total is from the truth, when it is not exact. */
export type TotalAccuracy = 'estimate' | 'lowerBound';

interface LogsResponse {
  logs: LogEntry[];
  total: number;
  /** Absent when `total` is exact: else a guess, or a count that stopped early (there are `total` or more). */
  totalAccuracy?: TotalAccuracy;
  hasMore?: boolean; // true if there are more pages
  limit: number;
  offset: number;
  nextCursor?: string;
}

export type SearchMode = 'fulltext' | 'substring';

interface LogFilters {
  projectId?: string | string[];
  service?: string | string[];
  level?: string | string[];
  hostname?: string | string[];
  traceId?: string;
  sessionId?: string;
  from?: string;
  to?: string;
  q?: string;
  searchMode?: SearchMode;
  limit?: number;
  offset?: number;
  cursor?: string;
  metadataFilters?: MetadataFilterInput[];
}

/** Scope and query shared by the explorer endpoints (histogram, facets). */
export interface LogScopeParams {
  projectId: string | string[];
  q?: string;
  from: string;
  to: string;
}

export interface LogHistogramBucket {
  time: string;
  total: number;
  byLevel: Partial<Record<LogLevel, number>>;
}

export interface LogHistogramResponse {
  buckets: LogHistogramBucket[];
  bucketSeconds: number;
  total: number;
  from: string;
  to: string;
}

export interface LogFacet {
  /** Echoes the requested grammar key (`host`, not `hostname`). */
  field: string;
  values: { value: string; count: number }[];
  otherCount: number;
}

export interface LogFieldInfo {
  key: string;
  occurrences: number;
}

export interface LogContextResponse {
  before: LogEntry[];
  current: LogEntry | null;
  after: LogEntry[];
  /** The service and host the server filtered on (derived from the reference log). */
  applied: { service: string | null; hostname: string | null };
}

interface StatsResponse {
  timeseries: {
    bucket: string;
    total: number;
    by_level: Record<string, number>;
  }[];
  top_services: {
    service: string;
    count: number;
  }[];
  top_errors: {
    message: string;
    count: number;
  }[];
}

interface StatsFilters {
  service?: string;
  from?: string;
  to?: string;
  interval?: '1m' | '5m' | '1h' | '1d';
}

function appendProjectIds(params: URLSearchParams, projectId: string | string[]): void {
  if (Array.isArray(projectId)) {
    projectId.forEach((id) => params.append('projectId', id));
  } else {
    params.append('projectId', projectId);
  }
}

function appendScope(params: URLSearchParams, scope: LogScopeParams): void {
  appendProjectIds(params, scope.projectId);
  if (scope.q) params.append('q', scope.q);
  params.append('from', scope.from);
  params.append('to', scope.to);
}

/**
 * Turn a failed response into an error: a 400 whose JSON body carries a numeric
 * `position` is a query parse error (`LogQueryError`). So is a 400 without one
 * for a query with a regex: the database refused it. A 503 keeps the server's
 * message (a query that ran too long), anything else the historical
 * `<fallback>: <statusText>` one.
 */
async function throwForResponse(response: Response, fallback: string, q?: string | null): Promise<never> {
  if (response.status === 400 || response.status === 503) {
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (body && typeof body === 'object') {
      const { error, position, code } = body as { error?: unknown; position?: unknown; code?: unknown };
      if (response.status === 503) {
        if (typeof error === 'string' && error) throw new Error(error);
      } else if (typeof position === 'number') {
        throw new LogQueryError(typeof error === 'string' ? error : 'Invalid query', position);
      } else {
        const regexes = [...(q ?? '').matchAll(/~i?\(/g)];
        if (regexes.length > 0 && code === undefined && typeof error === 'string') {
          // With several, the server does not say which one it refused.
          throw new LogQueryError(error, regexes.length === 1 ? regexes[0].index : -1);
        }
      }
    }
  }
  throw new Error(`${fallback}: ${response.statusText}`);
}

export class LogsAPI {
  constructor(private getToken: () => string | null) { }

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

  private async getJson<T>(path: string, params: URLSearchParams, fallback: string): Promise<T> {
    const response = await fetch(`${getApiBaseUrl()}${path}?${params.toString()}`, {
      method: 'GET',
      headers: this.getHeaders(),
    });
    if (!response.ok) await throwForResponse(response, fallback, params.get('q'));
    return response.json();
  }

  async getLogs(filters: LogFilters = {}): Promise<LogsResponse> {
    const params = new URLSearchParams();

    if (filters.projectId) appendProjectIds(params, filters.projectId);

    if (filters.service) {
      if (Array.isArray(filters.service)) {
        filters.service.forEach((svc) => params.append('service', svc));
      } else {
        params.append('service', filters.service);
      }
    }

    if (filters.level) {
      if (Array.isArray(filters.level)) {
        filters.level.forEach((level) => params.append('level', level));
      } else {
        params.append('level', filters.level);
      }
    }

    if (filters.hostname) {
      if (Array.isArray(filters.hostname)) {
        filters.hostname.forEach((h) => params.append('hostname', h));
      } else {
        params.append('hostname', filters.hostname);
      }
    }

    if (filters.traceId) params.append('traceId', filters.traceId);
    if (filters.sessionId) params.append('sessionId', filters.sessionId);
    if (filters.from) params.append('from', filters.from);
    if (filters.to) params.append('to', filters.to);
    if (filters.q) params.append('q', filters.q);
    if (filters.searchMode) params.append('searchMode', filters.searchMode);
    if (filters.limit) params.append('limit', filters.limit.toString());
    if (filters.offset != null) params.append('offset', filters.offset.toString());
    if (filters.cursor) params.append('cursor', filters.cursor);
    if (filters.metadataFilters && filters.metadataFilters.length > 0) {
      params.set('metadata_filters', JSON.stringify(filters.metadataFilters));
    }

    return this.getJson<LogsResponse>('/logs', params, 'Failed to fetch logs');
  }

  async getHistogram(p: LogScopeParams & { bucketSeconds: number }): Promise<LogHistogramResponse> {
    const params = new URLSearchParams();
    appendScope(params, p);
    params.append('bucketSeconds', String(p.bucketSeconds));
    return this.getJson<LogHistogramResponse>('/logs/histogram', params, 'Failed to fetch log histogram');
  }

  /** Facets plus how many logs they were counted over (the newest matching ones on big projects). */
  async getFacets(
    p: LogScopeParams & { fields: string[]; limit?: number },
  ): Promise<{ facets: LogFacet[]; sampleSize: number | null }> {
    const params = new URLSearchParams();
    appendScope(params, p);
    params.append('fields', p.fields.join(','));
    if (p.limit != null) params.append('limit', String(p.limit));
    const data = await this.getJson<{ facets: LogFacet[]; sampleSize?: number }>('/logs/facets', params, 'Failed to fetch log facets');
    return { facets: data.facets, sampleSize: typeof data.sampleSize === 'number' ? data.sampleSize : null };
  }

  async getFields(p: {
    projectId: string | string[];
    from: string;
    to: string;
    sampleSize?: number;
  }): Promise<LogFieldInfo[]> {
    const params = new URLSearchParams();
    appendProjectIds(params, p.projectId);
    params.append('from', p.from);
    params.append('to', p.to);
    if (p.sampleSize != null) params.append('sampleSize', String(p.sampleSize));
    const data = await this.getJson<{ fields: LogFieldInfo[] }>('/logs/fields', params, 'Failed to fetch log fields');
    return data.fields;
  }

  async getStats(filters: StatsFilters = {}): Promise<StatsResponse> {
    const params = new URLSearchParams();

    if (filters.service) params.append('service', filters.service);
    if (filters.from) params.append('from', filters.from);
    if (filters.to) params.append('to', filters.to);
    if (filters.interval) params.append('interval', filters.interval);

    const url = `${getApiBaseUrl()}/stats?${params.toString()}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch stats: ${response.statusText}`);
    }

    return response.json();
  }

  async createLogsWebSocket(filters: {
    projectId: string;
    service?: string;
    level?: string;
    hostname?: string;
    q?: string;
  }): Promise<WebSocket> {
    const params = new URLSearchParams();
    params.append('projectId', filters.projectId);
    if (filters.service) params.append('service', filters.service);
    if (filters.level) params.append('level', filters.level);
    if (filters.hostname) params.append('hostname', filters.hostname);
    if (filters.q) params.append('q', filters.q);

    // Pass a short-lived single-use ticket instead of the session token so the
    // long-lived token never appears in the WebSocket URL (and thus in proxy logs).
    const ticket = await requestStreamTicket(this.getToken());
    params.append('ticket', ticket);

    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    // getApiUrl() may be empty (same-origin reverse proxy) or a relative path, in
    // which case `new URL(...)` would throw "Invalid URL". Resolve against the
    // current location and fall back to the page host for the same-origin case.
    const apiBase = getApiUrl();
    const apiHost = apiBase ? new URL(apiBase, window.location.href).host : window.location.host;
    const wsUrl = `${wsProtocol}//${apiHost}/api/v1/logs/ws?${params.toString()}`;

    return new WebSocket(wsUrl);
  }

  closeLogsWebSocket(ws: WebSocket) {
    ws.close();
  }

  /**
   * Logs around a reference log. The server derives the service and host for
   * `sameService` / `sameHost` from the reference `logId` (or the log at `time`),
   * so the client never sends service or host values.
   */
  async getLogContext(params: {
    projectId: string;
    time: string;
    logId?: string;
    before?: number;
    after?: number;
    sameService?: boolean;
    sameHost?: boolean;
  }): Promise<LogContextResponse> {
    const queryParams = new URLSearchParams();
    queryParams.append('projectId', params.projectId);
    queryParams.append('time', params.time);
    if (params.logId) queryParams.append('logId', params.logId);
    if (params.before != null) queryParams.append('before', params.before.toString());
    if (params.after != null) queryParams.append('after', params.after.toString());
    if (params.sameService) queryParams.append('sameService', 'true');
    if (params.sameHost) queryParams.append('sameHost', 'true');

    return this.getJson<LogContextResponse>('/logs/context', queryParams, 'Failed to fetch log context');
  }

  async getServices(params: {
    projectId: string | string[];
    from?: string;
    to?: string;
  }): Promise<string[]> {
    const queryParams = new URLSearchParams();

    appendProjectIds(queryParams, params.projectId);

    if (params.from) queryParams.append('from', params.from);
    if (params.to) queryParams.append('to', params.to);

    const url = `${getApiBaseUrl()}/logs/services?${queryParams.toString()}`;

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

  async getHostnames(params: {
    projectId: string | string[];
    from?: string;
    to?: string;
  }): Promise<string[]> {
    const queryParams = new URLSearchParams();

    appendProjectIds(queryParams, params.projectId);

    if (params.from) queryParams.append('from', params.from);
    if (params.to) queryParams.append('to', params.to);

    const url = `${getApiBaseUrl()}/logs/hostnames?${queryParams.toString()}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch hostnames: ${response.statusText}`);
    }

    const data = await response.json();
    return data.hostnames;
  }

  async getLogById(logId: string, projectId: string): Promise<{ log: LogEntry } | null> {
    const queryParams = new URLSearchParams();
    queryParams.append('projectId', projectId);

    const url = `${getApiBaseUrl()}/logs/${logId}?${queryParams.toString()}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      throw new Error(`Failed to fetch log: ${response.statusText}`);
    }

    return response.json();
  }
}

export const logsAPI = new LogsAPI(getAuthToken);
