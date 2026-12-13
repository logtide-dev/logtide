import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { gzipSync } from 'zlib';
import { build } from '../../../server.js';
import { createTestApiKey } from '../../helpers/index.js';

// A reverse proxy that forwards only /api to the backend (the common single
// domain setup) cannot reach /v1/otlp, so the same routes also answer under
// /api/v1/otlp.
describe('OTLP routes under the /api prefix', () => {
  let app: any;
  let apiKey: string;

  beforeEach(async () => {
    if (!app) {
      app = await build();
      await app.ready();
    }
    apiKey = (await createTestApiKey({ name: 'OTLP api prefix key' })).plainKey;
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  const nanos = () => String(Date.now() * 1000000);

  const post = (url: string, body: unknown, gzip = true) =>
    app.inject({
      method: 'POST',
      url,
      headers: {
        'content-type': 'application/json',
        ...(gzip ? { 'content-encoding': 'gzip' } : {}),
        'x-api-key': apiKey,
      },
      payload: gzip ? gzipSync(Buffer.from(JSON.stringify(body))) : JSON.stringify(body),
    });

  it('accepts gzip metrics on /api/v1/otlp/metrics', async () => {
    const response = await post('/api/v1/otlp/metrics', {
      resourceMetrics: [{
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'proxmox-ve' } }] },
        scopeMetrics: [{
          scope: {},
          metrics: [{
            name: 'proxmox_storage_avail',
            unit: 'bytes',
            gauge: { dataPoints: [{ asInt: 14783754240, timeUnixNano: Date.now() * 1000000 }] },
          }],
        }],
      }],
    });

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.payload).partialSuccess.rejectedDataPoints).toBe(0);
  });

  it('accepts gzip logs on /api/v1/otlp/logs', async () => {
    const response = await post('/api/v1/otlp/logs', {
      resourceLogs: [{
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'api-prefix' } }] },
        scopeLogs: [{
          logRecords: [{ timeUnixNano: nanos(), severityNumber: 9, body: { stringValue: 'hello' } }],
        }],
      }],
    });

    expect(response.statusCode).toBe(200);
  });

  it('accepts gzip traces on /api/v1/otlp/traces', async () => {
    const response = await post('/api/v1/otlp/traces', {
      resourceSpans: [{
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'api-prefix' } }] },
        scopeSpans: [{
          spans: [{
            traceId: '5b8efff798038103d269b633813fc60c',
            spanId: 'eee19b7ec3c1b174',
            name: 'op',
            kind: 1,
            startTimeUnixNano: nanos(),
            endTimeUnixNano: nanos(),
          }],
        }],
      }],
    });

    expect(response.statusCode).toBe(200);
  });

  it('answers the health check on /api/v1/otlp/metrics', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/otlp/metrics',
      headers: { 'x-api-key': apiKey },
    });

    expect(response.statusCode).toBe(200);
  });

  it('still requires an API key under the /api prefix', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/otlp/metrics',
      headers: { 'content-type': 'application/json' },
      payload: '{}',
    });

    expect(response.statusCode).toBe(401);
  });

  it('answers 404, not a JSON parse error, for a gzip body on an unknown route', async () => {
    const response = await post('/api/v1/no-such-route', { a: 1 });

    expect(response.statusCode).toBe(404);
  });
});
