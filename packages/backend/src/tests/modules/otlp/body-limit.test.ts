/**
 * The size of an OTLP/HTTP export is bounded, on the wire and once inflated.
 * What is stored is a stand-in, so no database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { gzipSync } from 'node:zlib';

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
import { config } from '../../../config/index.js';

const LIMIT = 64 * 1024;

describe('size of an OTLP/HTTP export', () => {
  let app: FastifyInstance;
  const configured = config.OTLP_MAX_BODY_BYTES;

  beforeAll(async () => {
    // Before the routes are registered: they read their bodyLimit then.
    config.OTLP_MAX_BODY_BYTES = LIMIT;
    app = Fastify({ bodyLimit: 1024 });
    app.setErrorHandler((error: any, _request, reply) => {
      reply.code(error.statusCode ?? 500).send({ statusCode: error.statusCode ?? 500, error: error.message });
    });
    app.addHook('onRequest', async (request: any) => void (request.projectId = 'project'));
    await app.register(otlpRoutes);
    await app.register(otlpTraceRoutes);
    await app.register(otlpMetricRoutes);
    await app.ready();
  });
  afterAll(async () => {
    config.OTLP_MAX_BODY_BYTES = configured;
    await app.close();
  });

  beforeEach(() => {
    ingest.logs.mockReset().mockResolvedValue({ rejected: 0, errorMessage: '' });
    ingest.traces.mockReset().mockResolvedValue({ partialSuccess: { rejectedSpans: 0 } });
    ingest.metrics.mockReset().mockResolvedValue({ rejected: 0, errorMessage: '' });
  });

  const post = (signal: string, payload: Buffer, type: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: `/v1/otlp/${signal}`, payload, headers: { 'content-type': type, ...headers } });

  const json = (size: number) => Buffer.from(JSON.stringify({ padding: 'x'.repeat(size) }));
  const over = json(LIMIT);
  const under = json(LIMIT - 100);

  describe.each(['logs', 'traces', 'metrics'] as const)('%s', (signal) => {
    it.each([
      ['JSON', over, 'application/json', {}],
      ['gzip JSON', gzipSync(over), 'application/json', { 'content-encoding': 'gzip' }],
      ['protobuf', Buffer.alloc(LIMIT + 1), 'application/x-protobuf', {}],
      ['gzip protobuf', gzipSync(Buffer.alloc(LIMIT * 200)), 'application/x-protobuf', { 'content-encoding': 'gzip' }],
      ['gzip without its header', gzipSync(Buffer.alloc(LIMIT * 200)), 'application/x-protobuf', {}],
    ])('refuses %s over the limit with 413 and stores nothing', async (_name, payload, type, headers) => {
      const res = await post(signal, payload, type, headers);
      expect(res.statusCode).toBe(413);
      expect(ingest[signal]).not.toHaveBeenCalled();
      if (type === 'application/json') {
        expect(res.headers['content-type']).toContain('application/json');
        expect(res.body.length).toBeGreaterThan(2);
      } else {
        // google.rpc.Status with code RESOURCE_EXHAUSTED
        expect(res.headers['content-type']).toBe('application/x-protobuf');
        expect([...res.rawPayload.subarray(0, 2)]).toEqual([8, 8]);
      }
    });

    it('takes what is within it, plain or gzip', async () => {
      expect((await post(signal, under, 'application/json')).statusCode).toBe(200);
      expect((await post(signal, gzipSync(under), 'application/json', { 'content-encoding': 'gzip' })).statusCode).toBe(200);
    });
  });
});
