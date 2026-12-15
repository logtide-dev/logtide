import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// $lib/config pulls in $app/environment (a SvelteKit virtual module that does
// not resolve under plain vitest), so both helpers are mocked at module level.
vi.mock('$lib/config', () => ({
  getApiBaseUrl: () => '/api/v1',
}));
vi.mock('$lib/utils/auth', () => ({
  getAuthToken: () => 'tok',
}));
vi.mock('./stream-tickets', () => ({
  requestStreamTicket: async () => 'ticket',
}));

import { TracesAPI } from './traces';

type FetchResult = { ok: boolean; status?: number; statusText?: string; json: () => Promise<unknown> };

describe('TracesAPI', () => {
  let capturedUrl: string | null = null;
  let capturedInit: RequestInit | undefined;
  let result: FetchResult;
  let api: TracesAPI;

  beforeEach(() => {
    capturedUrl = null;
    capturedInit = undefined;
    result = { ok: true, status: 200, json: async () => ({}) };
    api = new TracesAPI(() => 'tok');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        capturedUrl = url;
        capturedInit = init;
        return result;
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const params = () => new URL(capturedUrl!, 'http://localhost').searchParams;

  it('getTraces sends operation, attr, sortBy and sortOrder only when set', async () => {
    result = { ok: true, json: async () => ({ traces: [], total: 0 }) };

    await api.getTraces({ projectId: 'p1' });
    expect(params().has('operation')).toBe(false);
    expect(params().has('attr')).toBe(false);
    expect(params().has('sortBy')).toBe(false);
    expect(params().has('sortOrder')).toBe(false);

    await api.getTraces({
      projectId: 'p1',
      operation: 'GET /a b',
      attr: 'http.method:GET',
      sortBy: 'duration',
      sortOrder: 'asc',
    });
    expect(params().get('operation')).toBe('GET /a b');
    expect(params().get('attr')).toBe('http.method:GET');
    expect(params().get('sortBy')).toBe('duration');
    expect(params().get('sortOrder')).toBe('asc');
  });

  it('getOperations sends operation and kinds=all only when given', async () => {
    result = { ok: true, json: async () => ({ operations: [] }) };
    await api.getOperations({ projectId: 'p1', operation: 'GET /a b', kinds: 'all' });
    expect(params().get('operation')).toBe('GET /a b');
    expect(params().get('kinds')).toBe('all');

    await api.getOperations({ projectId: 'p1', operation: '' });
    expect(params().has('operation')).toBe(false);
    expect(params().has('kinds')).toBe(false);
  });

  it('getTraceSpans returns spans with the total', async () => {
    result = { ok: true, json: async () => ({ spans: [{ span_id: 'a' }], total: 12000 }) };
    const out = await api.getTraceSpans('t1', 'p1');
    expect(out).toEqual({ spans: [{ span_id: 'a' }], total: 12000 });
    expect(capturedUrl).toContain('/api/v1/traces/t1/spans?');
    expect(params().get('projectId')).toBe('p1');
  });

  it('getTraceSpans falls back to the span count when the total is missing', async () => {
    result = { ok: true, json: async () => ({ spans: [{ span_id: 'a' }, { span_id: 'b' }] }) };
    expect((await api.getTraceSpans('t1', 'p1')).total).toBe(2);
  });

  it('getOperations builds the query string and returns the operations array', async () => {
    const rows = [
      {
        service: 'api',
        operation: 'GET /a',
        count: 3,
        errorCount: 1,
        errorRate: 1 / 3,
        avgMs: 10,
        p50Ms: 9,
        p95Ms: 20,
        p99Ms: 30,
        throughputPerMin: 0.1,
      },
    ];
    result = { ok: true, json: async () => ({ operations: rows }) };

    const out = await api.getOperations({
      projectId: 'p1',
      service: 'api',
      from: '2026-10-22T10:00:00.000Z',
      to: '2026-10-22T11:00:00.000Z',
      limit: 20,
    });

    expect(out).toEqual(rows);
    expect(capturedUrl).toContain('/api/v1/traces/operations?');
    expect(params().get('projectId')).toBe('p1');
    expect(params().get('service')).toBe('api');
    expect(params().get('from')).toBe('2026-10-22T10:00:00.000Z');
    expect(params().get('to')).toBe('2026-10-22T11:00:00.000Z');
    expect(params().get('limit')).toBe('20');
  });

  it('getLatencyHistogram passes service and operation', async () => {
    const histogram = { bounds: [1, 10], counts: [0, 1, 2] };
    result = { ok: true, json: async () => histogram };

    const out = await api.getLatencyHistogram({ projectId: 'p1', service: 'api', operation: 'GET /a' });

    expect(out).toEqual(histogram);
    expect(capturedUrl).toContain('/api/v1/traces/latency-histogram?');
    expect(params().get('service')).toBe('api');
    expect(params().get('operation')).toBe('GET /a');
  });

  it('getErrorGroupsByTrace returns [] on 404', async () => {
    result = { ok: false, status: 404, statusText: 'Not Found', json: async () => ({}) };
    expect(await api.getErrorGroupsByTrace('t1', 'p1', 'o1')).toEqual([]);
  });

  it('getErrorGroupsByTrace returns [] when the request throws', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network');
      })
    );
    expect(await api.getErrorGroupsByTrace('t1', 'p1', 'o1')).toEqual([]);
  });

  it('getErrorGroupsByTrace maps the groups array', async () => {
    const groups = [
      {
        errorGroupId: 'g1',
        status: 'open',
        exceptionType: 'TypeError',
        exceptionMessage: null,
        projectId: 'p1',
        logId: 'l1',
        spanId: 's1',
        occurredAt: '2026-10-22T10:00:00.000Z',
      },
    ];
    result = { ok: true, json: async () => ({ groups }) };

    const out = await api.getErrorGroupsByTrace('t 1', 'p1', 'o1');

    expect(out).toEqual(groups);
    expect(capturedUrl).toContain('/api/v1/error-groups/by-trace/t%201?');
    expect(params().get('organizationId')).toBe('o1');
    expect(params().get('projectId')).toBe('p1');
  });

  it('getSpanLogs sends q=span:<id> with the window', async () => {
    const logs = [{ time: '2026-10-22T10:00:00.000Z', level: 'error', service: 'api', message: 'boom' }];
    result = { ok: true, json: async () => ({ logs }) };

    const out = await api.getSpanLogs({
      projectId: 'p1',
      spanId: 'abc123',
      from: '2026-10-22T09:55:00.000Z',
      to: '2026-10-22T10:05:00.000Z',
      limit: 50,
    });

    expect(out).toEqual(logs);
    expect(capturedUrl).toContain('/api/v1/logs?');
    expect(params().get('q')).toBe('span:abc123');
    expect(params().get('projectId')).toBe('p1');
    expect(params().get('from')).toBe('2026-10-22T09:55:00.000Z');
    expect(params().get('to')).toBe('2026-10-22T10:05:00.000Z');
    expect(params().get('limit')).toBe('50');
    expect((capturedInit?.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('getTraces appends one service key per value, never joined', async () => {
    result = { ok: true, json: async () => ({ traces: [], total: 0 }) };
    await api.getTraces({ projectId: 'p1', service: ['a', 'b,c'] });
    expect(capturedUrl).toContain('service=a&service=b%2Cc');
    expect(params().getAll('service')).toEqual(['a', 'b,c']);
  });

  it('getTraces sends rootService as a single key when a string', async () => {
    result = { ok: true, json: async () => ({ traces: [], total: 0 }) };
    await api.getTraces({ projectId: 'p1', rootService: 'a,b' });
    expect(capturedUrl).toContain('rootService=a%2Cb');
    expect(params().getAll('rootService')).toEqual(['a,b']);
  });

  it('getTraces repeats rootService for arrays', async () => {
    result = { ok: true, json: async () => ({ traces: [], total: 0 }) };
    await api.getTraces({ projectId: 'p1', rootService: ['a', 'b'] });
    expect(params().getAll('rootService')).toEqual(['a', 'b']);
  });

  it('getTraces round-trips operationExact with special characters', async () => {
    result = { ok: true, json: async () => ({ traces: [], total: 0 }) };
    const op = 'GET /a?b=c&d#e,f "q" 100%_';
    await api.getTraces({ projectId: 'p1', operationExact: op });
    expect(params().get('operationExact')).toBe(op);
  });

  it('getTraces sends limit 200', async () => {
    result = { ok: true, json: async () => ({ traces: [], total: 0 }) };
    await api.getTraces({ projectId: 'p1', limit: 200 });
    expect(params().get('limit')).toBe('200');
  });

  it('getTraceFacets calls /traces/facets with the same encoding and limit', async () => {
    const facets = {
      status: { error: 1, ok: 2 },
      services: [{ value: 'a', count: 3 }],
      operations: [],
    };
    result = { ok: true, json: async () => facets };
    const out = await api.getTraceFacets({
      projectId: 'p1',
      service: ['a', 'b,c'],
      rootService: 'x,y',
      operationExact: 'GET /a?b=c&d',
      limit: 20,
    });
    expect(out).toEqual(facets);
    expect(capturedUrl).toContain('/api/v1/traces/facets?');
    expect(capturedUrl).toContain('service=a&service=b%2Cc');
    expect(params().getAll('rootService')).toEqual(['x,y']);
    expect(params().get('operationExact')).toBe('GET /a?b=c&d');
    expect(params().get('limit')).toBe('20');
  });

  it('getTraceVolume calls /traces/volume and returns the array', async () => {
    const buckets = [{ time: '2026-10-22T10:00:00.000Z', total: 5, errors: 1 }];
    result = { ok: true, json: async () => buckets };
    const out = await api.getTraceVolume({
      projectId: 'p1',
      from: '2026-10-22T09:00:00.000Z',
      to: '2026-10-22T10:00:00.000Z',
      error: true,
    });
    expect(out).toEqual(buckets);
    expect(capturedUrl).toContain('/api/v1/traces/volume?');
    expect(params().get('from')).toBe('2026-10-22T09:00:00.000Z');
    expect(params().get('to')).toBe('2026-10-22T10:00:00.000Z');
    expect(params().get('error')).toBe('true');
  });

  it('facets and volume throw with the status text on a non-ok response', async () => {
    result = { ok: false, status: 500, statusText: 'Boom', json: async () => ({}) };
    await expect(api.getTraceFacets({ projectId: 'p1' })).rejects.toThrow(
      'Failed to fetch trace facets: Boom'
    );
    await expect(
      api.getTraceVolume({ projectId: 'p1', from: 'a', to: 'b' })
    ).rejects.toThrow('Failed to fetch trace volume: Boom');
  });

  it('a non-ok response throws with the status text', async () => {
    result = { ok: false, status: 500, statusText: 'Internal Server Error', json: async () => ({}) };
    await expect(api.getOperations({ projectId: 'p1' })).rejects.toThrow('Internal Server Error');
  });
  describe('createTracesEventSource', () => {
    class FakeEventSource {
      static url = '';
      static init: EventSourceInit | undefined;
      constructor(url: string, init?: EventSourceInit) {
        FakeEventSource.url = url;
        FakeEventSource.init = init;
      }
    }

    beforeEach(() => {
      vi.stubGlobal('EventSource', FakeEventSource);
    });

    const streamParams = () => new URL(FakeEventSource.url, 'http://localhost').searchParams;

    it('sends rootService as one key per value, never joined', async () => {
      await api.createTracesEventSource({ projectId: 'p1', rootService: ['a,b', 'web'] });
      expect(streamParams().getAll('rootService')).toEqual(['a,b', 'web']);
      expect(streamParams().has('service')).toBe(false);
    });

    it('sends the duration bounds, the exact root operation and the error flag', async () => {
      await api.createTracesEventSource({
        projectId: 'p1',
        error: true,
        minDurationMs: 250,
        maxDurationMs: 4000,
        operationExact: 'GET /a b',
      });
      const p = streamParams();
      expect(p.get('minDurationMs')).toBe('250');
      expect(p.get('maxDurationMs')).toBe('4000');
      expect(p.get('operationExact')).toBe('GET /a b');
      expect(p.get('error')).toBe('true');
      expect(p.get('ticket')).toBe('ticket');
    });

    // The stream answers with a wildcard origin, which browsers refuse for a credentialed request.
    it('authenticates with the ticket only, without credentials', async () => {
      await api.createTracesEventSource({ projectId: 'p1' });
      expect(FakeEventSource.init?.withCredentials ?? false).toBe(false);
    });

    it('sends only the project when nothing else is set', async () => {
      await api.createTracesEventSource({ projectId: 'p1' });
      expect([...streamParams().keys()].sort()).toEqual(['projectId', 'ticket']);
    });
  });
});
