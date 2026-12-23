/**
 * OTLP/HTTP answers in the encoding of the request: a protobuf exporter cannot
 * read JSON. What is stored is a stand-in, so no database.
 *
 * @see https://opentelemetry.io/docs/specs/otlp/#otlphttp-response
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import protobuf from 'protobufjs/minimal.js';

const { ingest } = vi.hoisted(() => ({ ingest: { logs: vi.fn(), traces: vi.fn(), metrics: vi.fn() } }));
vi.mock('../../../modules/otlp/ingest-logs.js', () => ({ ingestOtlpLogs: ingest.logs }));
vi.mock('../../../modules/otlp/ingest-traces.js', () => ({
  ingestOtlpTraces: ingest.traces,
  buildPartialSuccess: vi.fn(),
}));
vi.mock('../../../modules/otlp/ingest-metrics.js', () => ({ ingestOtlpMetrics: ingest.metrics }));
vi.mock('../../../modules/otlp/project.js', () => ({ findProjectOrganization: async () => 'org' }));
vi.mock('../../../modules/projects/trace-sampling.js', () => ({
  getIngestProject: async () => ({ organizationId: 'org', traceSampleRate: 100 }),
}));

import otlpRoutes from '../../../modules/otlp/routes.js';
import otlpTraceRoutes from '../../../modules/otlp/trace-routes.js';
import otlpMetricRoutes from '../../../modules/otlp/metric-routes.js';
import { StorageUnavailableError } from '../../../modules/ingestion/storage-write.js';

const require = createRequire(import.meta.url);
// The very code the JavaScript protobuf exporters read a reply with.
const { ProtobufLogsSerializer, ProtobufTraceSerializer, ProtobufMetricsSerializer } =
  require('@opentelemetry/otlp-transformer');

const SIGNALS = [
  { signal: 'logs', serializer: ProtobufLogsSerializer, rejected: 'rejectedLogRecords', body: { resourceLogs: [] } },
  { signal: 'traces', serializer: ProtobufTraceSerializer, rejected: 'rejectedSpans', body: { resourceSpans: [] } },
  { signal: 'metrics', serializer: ProtobufMetricsSerializer, rejected: 'rejectedDataPoints', body: { resourceMetrics: [] } },
] as const;

/** google.rpc.Status: code and message. */
function readStatus(bytes: Buffer) {
  const reader = protobuf.Reader.create(bytes);
  const status = { code: 0, message: '' };
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if (tag === 8) status.code = reader.int32();
    else if (tag === 18) status.message = reader.string();
    else reader.skipType(tag & 7);
  }
  return status;
}

describe('OTLP/HTTP replies', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await app.register(rateLimit, { global: false, keyGenerator: (r) => String(r.headers['x-key'] ?? r.ip) });
    app.setErrorHandler((error: any, _request, reply) => {
      const code = error.statusCode ?? 500;
      if (error instanceof StorageUnavailableError) reply.header('Retry-After', '5');
      reply.code(code).send({ statusCode: code, error: error.message });
    });
    // What the authentication plugin does, before any route.
    app.addHook('onRequest', async (request: any, reply) => {
      if (request.headers['x-key'] === 'wrong') {
        return reply.code(401).send({ error: 'Unauthorized', message: 'Invalid API key' });
      }
      if (request.headers['x-key'] === 'down') throw new StorageUnavailableError();
      request.projectId = 'project';
    });
    await app.register(otlpRoutes);
    await app.register(otlpTraceRoutes);
    await app.register(otlpMetricRoutes);
    await app.register(otlpRoutes, { prefix: '/api' });
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    ingest.logs.mockReset().mockResolvedValue({ rejected: 0, errorMessage: '' });
    ingest.traces.mockReset().mockResolvedValue({ partialSuccess: { rejectedSpans: 0 } });
    ingest.metrics.mockReset().mockResolvedValue({ rejected: 0, errorMessage: '' });
  });

  const post = (url: string, payload: Buffer | string, type = 'application/x-protobuf', headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url, payload, headers: { 'content-type': type, ...headers } });

  describe.each(SIGNALS)('$signal', ({ signal, serializer, rejected, body }) => {
    const url = `/v1/otlp/${signal}`;
    // One empty resource entry: a real protobuf export with nothing in it.
    const message = Buffer.from([0x0a, 0x00]);
    const partial = () =>
      signal === 'traces'
        ? ingest.traces.mockResolvedValue({ partialSuccess: { rejectedSpans: 2, errorMessage: 'two refused' } })
        : ingest[signal].mockResolvedValue({ rejected: 2, errorMessage: 'two refused' });

    it('answers a protobuf export in protobuf, with partial_success unset', async () => {
      for (const type of ['application/x-protobuf', 'application/protobuf']) {
        const res = await post(url, message, type);
        expect(res.statusCode).toBe(200);
        expect(res.headers['content-type']).toBe('application/x-protobuf');
        expect(res.rawPayload).toHaveLength(0);
        expect(serializer.deserializeResponse(res.rawPayload).partialSuccess ?? null).toBeNull();
      }
    });

    it('answers a partial success in protobuf, also to a gzip export', async () => {
      partial();
      const res = await post(url, gzipSync(message), 'application/x-protobuf', { 'content-encoding': 'gzip' });
      expect(res.statusCode).toBe(200);
      const read = serializer.deserializeResponse(res.rawPayload).partialSuccess;
      expect(Number(read[rejected])).toBe(2);
      expect(read.errorMessage).toBe('two refused');
    });

    it('answers a failed storage with a Status and Retry-After', async () => {
      ingest[signal].mockRejectedValue(new StorageUnavailableError());
      const res = await post(url, message);
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.headers['content-type']).toBe('application/x-protobuf');
      expect(readStatus(res.rawPayload)).toEqual({ code: 14, message: 'temporary ingestion failure' });
    });

    it('answers unreadable bytes with a Status', async () => {
      const res = await post(url, Buffer.from([0x0a, 0xff, 0xff]));
      expect(res.statusCode).toBe(400);
      expect(readStatus(res.rawPayload).code).toBe(3);
    });

    it('answers what is refused before the route with a Status', async () => {
      const wrong = await post(url, message, 'application/x-protobuf', { 'x-key': 'wrong' });
      expect(wrong.statusCode).toBe(401);
      expect(readStatus(wrong.rawPayload)).toEqual({ code: 16, message: 'Invalid API key' });

      const down = await post(url, message, 'application/x-protobuf', { 'x-key': 'down' });
      expect(down.statusCode).toBe(503);
      expect(down.headers['retry-after']).toBe('5');
      expect(readStatus(down.rawPayload).code).toBe(14);
    });

    it.each([
      ['a JSON client', 'application/json', JSON.stringify(body)],
      ['JSON sent as protobuf', 'application/x-protobuf', JSON.stringify(body)],
      ['gzip JSON sent as protobuf', 'application/x-protobuf', gzipSync(JSON.stringify(body))],
    ])('answers %s in JSON as before', async (_name, type, payload) => {
      partial();
      const res = await post(url, payload, type);
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.json()).toEqual({ partialSuccess: { [rejected]: 2, errorMessage: 'two refused' } });
    });

    it('leaves the errors of a JSON client as they are', async () => {
      const res = await post(url, '{}', 'application/json', { 'x-key': 'wrong' });
      // The response schema of the route keeps `error` only, as it always did.
      expect(res.json()).toEqual({ error: 'Unauthorized' });
    });
  });

  it('answers a rate limited protobuf export with a Status', async () => {
    const limited = Fastify();
    await limited.register(rateLimit, { max: 1, timeWindow: 60_000 });
    limited.addHook('onRequest', async (request: any) => void (request.projectId = 'project'));
    await limited.register(otlpTraceRoutes);
    const send = () =>
      limited.inject({
        method: 'POST',
        url: '/v1/otlp/traces',
        payload: Buffer.from([0x0a, 0x00]),
        headers: { 'content-type': 'application/x-protobuf' },
      });
    let res = await send();
    for (let i = 0; i < 20_000 && res.statusCode !== 429; i++) res = await send();
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
    expect(readStatus(res.rawPayload).code).toBe(8);
    await limited.close();
  });

  it('also answers in protobuf under /api', async () => {
    const res = await post('/api/v1/otlp/logs', Buffer.from([0x0a, 0x00]));
    expect(res.headers['content-type']).toBe('application/x-protobuf');
  });
});
