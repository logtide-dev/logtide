import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AlertsAPI } from './alerts';

const fetchMock = vi.fn();

function ok(body: unknown, status = 200) {
  return Promise.resolve({
    ok: true,
    status,
    json: () => Promise.resolve(body),
  } as Response);
}

describe('AlertsAPI lifecycle', () => {
  const api = new AlertsAPI(() => 'tok');

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('snooze posts until with organizationId', async () => {
    fetchMock.mockReturnValue(ok({ alertRule: { id: 'r1' } }));
    await api.snoozeAlertRule('org1', 'r1', '2026-10-23T00:00:00.000Z');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/api/v1/alerts/r1/snooze?organizationId=org1');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ until: '2026-10-23T00:00:00.000Z' });
    expect(init.headers.Authorization).toBe('Bearer tok');
  });

  it('unsnooze issues DELETE', async () => {
    fetchMock.mockReturnValue(ok({ alertRule: { id: 'r1' } }));
    await api.unsnoozeAlertRule('org1', 'r1');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/api/v1/alerts/r1/snooze?organizationId=org1');
    expect(init.method).toBe('DELETE');
  });

  it('getAlertRules returns new lifecycle fields untouched', async () => {
    const rule = {
      id: 'r1',
      query: 'timeout',
      state: 'firing',
      lastTriggeredAt: '2026-10-22T10:00:00Z',
      snoozedUntil: null,
      renotifyMinutes: 60,
      triggersLast24h: 4,
    };
    fetchMock.mockReturnValue(ok({ alertRules: [rule] }));
    const res = await api.getAlertRules('org1');
    expect(res.alertRules[0]).toEqual(rule);
  });

  it('previewAlertRule forwards query and metadataFilters', async () => {
    fetchMock.mockReturnValue(ok({ preview: {} }));
    await api.previewAlertRule({
      organizationId: 'org1',
      level: ['error'],
      threshold: 5,
      timeWindow: 5,
      previewRange: '7d',
      query: 'timeout',
      metadataFilters: [{ key: 'env', op: 'equals', value: 'prod' }],
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.query).toBe('timeout');
    expect(body.metadataFilters).toEqual([{ key: 'env', op: 'equals', value: 'prod' }]);
  });
});

describe('AlertsAPI errors', () => {
  const api = new AlertsAPI(() => 'tok');

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  function fail(status: number, body: unknown) {
    return Promise.resolve({
      ok: false,
      status,
      json: () => (body === undefined ? Promise.reject(new Error('no body')) : Promise.resolve(body)),
    } as Response);
  }

  it('surfaces the backend error text instead of the status code', async () => {
    fetchMock.mockReturnValue(fail(400, { statusCode: 400, error: 'Threshold must be at least 1' }));
    await expect(api.snoozeAlertRule('org1', 'r1', '2026-10-23T00:00:00.000Z')).rejects.toThrow(
      'Threshold must be at least 1'
    );
  });

  it('still reads a message field', async () => {
    fetchMock.mockReturnValue(fail(409, { message: 'Rule changed meanwhile' }));
    await expect(api.unsnoozeAlertRule('org1', 'r1')).rejects.toThrow('Rule changed meanwhile');
  });

  it('falls back to a generic text when the body is not JSON', async () => {
    fetchMock.mockReturnValue(fail(502, undefined));
    await expect(api.unsnoozeAlertRule('org1', 'r1')).rejects.toThrow('Request failed');
  });
});

describe('AlertsAPI span rules', () => {
  const api = new AlertsAPI(() => 'tok');
  const config = {
    measure: 'p95Ms' as const,
    filters: {},
    groupBy: [],
    condition: 'above' as const,
    threshold: 500,
    window: '5m' as const,
    forEvaluations: 2,
    severity: 'high' as const,
    minSpans: 10,
  };

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('previewSpan posts the project and the config as is, with the abort signal', async () => {
    fetchMock.mockReturnValue(ok({ wouldFire: 2, groups: [] }));
    const controller = new AbortController();
    const res = await api.previewSpan({ projectId: 'p1', spanConfig: config }, { signal: controller.signal });
    expect(res.wouldFire).toBe(2);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/api/v1/alerts/span-preview');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ projectId: 'p1', spanConfig: config });
    expect(init.signal).toBe(controller.signal);
  });

  it('keeps the capability code of a refused request', async () => {
    fetchMock.mockReturnValue(
      Promise.resolve({
        ok: false,
        status: 403,
        json: () => Promise.resolve({ error: 'Limit reached', code: 'capability.alerts.max_rules.limit_reached' }),
      } as Response)
    );
    await expect(api.createAlertRule({ organizationId: 'o', name: 'x', alertType: 'span', projectId: 'p', spanConfig: config })).rejects.toMatchObject({
      message: 'Limit reached',
      code: 'capability.alerts.max_rules.limit_reached',
      status: 403,
    });
  });
});
