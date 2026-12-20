import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { build } from '../../../server.js';
import { createTestContext, createTestTrace, createTestSpan, createTestProject, createTestLog } from '../../helpers/index.js';
import { db } from '../../../database/index.js';
import { tracesService } from '../../../modules/traces/service.js';
import crypto from 'crypto';
import { sql } from 'kysely';
import { QueryTimeoutError } from '@logtide/reservoir';
import { reservoir } from '../../../database/reservoir.js';

async function createSession(userId: string) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  await db
    .insertInto('sessions')
    .values({ user_id: userId, token, expires_at: expiresAt })
    .execute();
  return { token };
}

describe('Traces Routes', () => {
  let app: any;
  let context: Awaited<ReturnType<typeof createTestContext>>;
  let apiKey: string;

  beforeEach(async () => {
    if (!app) {
      app = await build();
      await app.ready();
    }

    context = await createTestContext();
    apiKey = context.apiKey.plainKey;
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  // ==========================================================================
  // GET /api/v1/traces
  // ==========================================================================
  describe('GET /api/v1/traces', () => {
    it('should return 401 without auth', async () => {
      const response = await request(app.server)
        .get('/api/v1/traces')
        .expect(401);

      expect(response.body.error).toBe('Unauthorized');
    });

    it('should return empty list when no traces', async () => {
      const response = await request(app.server)
        .get('/api/v1/traces')
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.traces).toEqual([]);
      expect(response.body.total).toBe(0);
    });

    it('should return traces for a project', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'my-service',
      });

      const response = await request(app.server)
        .get('/api/v1/traces')
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.traces).toHaveLength(1);
      expect(response.body.traces[0].service_name).toBe('my-service');
    });

    it('should filter by service', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'service-a',
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'service-b',
      });

      const response = await request(app.server)
        .get('/api/v1/traces')
        .query({ service: 'service-a' })
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.traces).toHaveLength(1);
      expect(response.body.traces[0].service_name).toBe('service-a');
    });

    it('should filter by error status', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        error: true,
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        error: false,
      });

      const response = await request(app.server)
        .get('/api/v1/traces')
        .query({ error: true })
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.traces).toHaveLength(1);
      expect(response.body.traces[0].error).toBe(true);
    });

    it('should filter by time range', async () => {
      const now = new Date();
      const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);

      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        startTime: yesterday,
        serviceName: 'old',
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        startTime: now,
        serviceName: 'new',
      });

      const response = await request(app.server)
        .get('/api/v1/traces')
        .query({
          from: new Date(now.getTime() - 1000).toISOString(),
          to: new Date(now.getTime() + 1000).toISOString(),
        })
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.traces).toHaveLength(1);
      expect(response.body.traces[0].service_name).toBe('new');
    });

    it('should paginate results', async () => {
      for (let i = 0; i < 5; i++) {
        await createTestTrace({
          projectId: context.project.id,
          organizationId: context.organization.id,
        });
      }

      const response = await request(app.server)
        .get('/api/v1/traces')
        .query({ limit: 2, offset: 0 })
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.traces).toHaveLength(2);
      expect(response.body.total).toBe(5);
    });

    it('should accept a CSV list of services and match any of them', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'svc-a',
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'svc-b',
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'svc-c',
      });

      const response = await request(app.server)
        .get('/api/v1/traces')
        .query({ service: 'svc-a,svc-b' })
        .set('x-api-key', apiKey)
        .expect(200);

      const services = response.body.traces.map((t: any) => t.service_name).sort();
      expect(services).toEqual(['svc-a', 'svc-b']);
    });

    it('should filter by minDurationMs', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        durationMs: 50,
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        durationMs: 500,
      });

      const response = await request(app.server)
        .get('/api/v1/traces')
        .query({ minDurationMs: 200 })
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.traces).toHaveLength(1);
      expect(response.body.traces[0].duration_ms).toBe(500);
    });

    it('should filter by maxDurationMs', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        durationMs: 50,
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        durationMs: 500,
      });

      const response = await request(app.server)
        .get('/api/v1/traces')
        .query({ maxDurationMs: 100 })
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.traces).toHaveLength(1);
      expect(response.body.traces[0].duration_ms).toBe(50);
    });

    it('should combine minDurationMs and maxDurationMs to bracket a range', async () => {
      for (const ms of [10, 100, 500, 2000]) {
        await createTestTrace({
          projectId: context.project.id,
          organizationId: context.organization.id,
          durationMs: ms,
        });
      }

      const response = await request(app.server)
        .get('/api/v1/traces')
        .query({ minDurationMs: 50, maxDurationMs: 1000 })
        .set('x-api-key', apiKey)
        .expect(200);

      const durations = response.body.traces.map((t: any) => t.duration_ms).sort((a: number, b: number) => a - b);
      expect(durations).toEqual([100, 500]);
    });
  });

  // ==========================================================================
  // GET /api/v1/traces/stream  (SSE live tail)
  // ==========================================================================
  describe('GET /api/v1/traces/stream', () => {
    it('should return 400 when no projectId is provided', async () => {
      const session = await createSession(context.user.id);
      const response = await request(app.server)
        .get('/api/v1/traces/stream')
        .set('Authorization', `Bearer ${session.token}`)
        .expect(400);
      expect(response.body.error).toContain('Project context missing');
    });

    it('should reject cross-project access with session auth', async () => {
      const other = await createTestContext();
      const session = await createSession(context.user.id);
      const response = await request(app.server)
        .get('/api/v1/traces/stream')
        .query({ projectId: other.project.id })
        .set('Authorization', `Bearer ${session.token}`)
        .expect(403);
      expect(response.body.error).toContain('Access denied');
    });

    it('should set SSE headers and emit the connected event via inject', async () => {
      // Fastify's inject buffers the full response, so for SSE we drive it
      // via app.inject and read the payload after the first tick. The
      // handler writes `type:"connected"` synchronously before the
      // setInterval starts, which is enough to exercise the headers + the
      // initial frame without having to bind the server to a socket.
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/traces/stream?projectId=${context.project.id}`,
        headers: { 'x-api-key': apiKey },
        payloadAsStream: true,
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/event-stream');
      const stream = res.stream();
      const chunk: Buffer = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          stream.destroy();
          reject(new Error('timeout waiting for connected frame'));
        }, 2000);
        stream.once('data', (b: Buffer) => {
          clearTimeout(timer);
          stream.destroy();
          resolve(b);
        });
        stream.once('error', (err: Error) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      expect(chunk.toString('utf8')).toContain('"type":"connected"');
    });

    it('polls the list without the count', async () => {
      const spy = vi.spyOn(tracesService, 'listTraces').mockResolvedValue({ traces: [] });
      try {
        const res = await app.inject({
          method: 'GET',
          url: `/api/v1/traces/stream?projectId=${context.project.id}`,
          headers: { 'x-api-key': apiKey },
          payloadAsStream: true,
        });
        const stream = res.stream();
        await vi.waitFor(() => expect(spy).toHaveBeenCalled(), { timeout: 3000, interval: 50 });
        stream.destroy();
        expect(spy.mock.calls[0][0]).toMatchObject({ skipTotal: true, limit: 100 });
      } finally {
        spy.mockRestore();
      }
    });
  });

  // ==========================================================================
  // GET /api/v1/traces/:traceId
  // ==========================================================================
  describe('GET /api/v1/traces/:traceId', () => {
    it('should return 401 without auth', async () => {
      const response = await request(app.server)
        .get('/api/v1/traces/some-trace-id')
        .expect(401);

      expect(response.body.error).toBe('Unauthorized');
    });

    it('should return 404 for non-existent trace', async () => {
      const response = await request(app.server)
        .get('/api/v1/traces/non-existent-trace')
        .set('x-api-key', apiKey)
        .expect(404);

      expect(response.body.error).toContain('Trace not found');
    });

    it('should return trace details', async () => {
      const trace = await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'my-service',
        rootOperationName: 'my-op',
        durationMs: 150,
      });

      const response = await request(app.server)
        .get(`/api/v1/traces/${trace.trace_id}`)
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.trace_id).toBe(trace.trace_id);
      expect(response.body.service_name).toBe('my-service');
      expect(response.body.root_operation_name).toBe('my-op');
      expect(response.body.duration_ms).toBe(150);
    });
  });

  // ==========================================================================
  // GET /api/v1/traces/:traceId/spans
  // ==========================================================================
  describe('GET /api/v1/traces/:traceId/spans', () => {
    it('should return 401 without auth', async () => {
      const response = await request(app.server)
        .get('/api/v1/traces/some-trace/spans')
        .expect(401);

      expect(response.body.error).toBe('Unauthorized');
    });

    it('should return empty spans for non-existent trace', async () => {
      const response = await request(app.server)
        .get('/api/v1/traces/non-existent/spans')
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.spans).toEqual([]);
    });

    it('should return spans for a trace', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();

      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        startTime: now,
        operationName: 'span-1',
      });
      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        startTime: new Date(now.getTime() + 100),
        operationName: 'span-2',
      });

      const response = await request(app.server)
        .get(`/api/v1/traces/${traceId}/spans`)
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.spans).toHaveLength(2);
      expect(response.body.spans[0].operation_name).toBe('span-1');
      expect(response.body.spans[1].operation_name).toBe('span-2');
    });

    it('applies limit and reports the summary span count as total', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        spanCount: 5,
      });
      for (let i = 0; i < 5; i++) {
        await createTestSpan({
          projectId: context.project.id,
          organizationId: context.organization.id,
          traceId,
          startTime: new Date(now.getTime() + i * 10),
          operationName: `span-${i}`,
        });
      }

      const response = await request(app.server)
        .get(`/api/v1/traces/${traceId}/spans`)
        .query({ limit: 2 })
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.spans).toHaveLength(2);
      expect(response.body.total).toBe(5);
    });

    it('falls back to the number of spans when the trace summary is missing', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      await createTestSpan({ projectId: context.project.id, organizationId: context.organization.id, traceId });

      const response = await request(app.server)
        .get(`/api/v1/traces/${traceId}/spans`)
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.spans).toHaveLength(1);
      expect(response.body.total).toBe(1);
    });

    it('rejects a limit above 10000', async () => {
      await request(app.server)
        .get('/api/v1/traces/some-trace/spans')
        .query({ limit: 10001 })
        .set('x-api-key', apiKey)
        .expect(400);
    });

    it('rejects a limit below 1', async () => {
      await request(app.server)
        .get('/api/v1/traces/some-trace/spans')
        .query({ limit: 0 })
        .set('x-api-key', apiKey)
        .expect(400);
    });

    it('returns the instrumentation scope on each span', async () => {
      const traceId = 'd4'.repeat(16);
      const now = Date.now() * 1000000;
      await request(app.server)
        .post('/v1/otlp/traces')
        .set('x-api-key', apiKey)
        .set('Content-Type', 'application/json')
        .send({
          resourceSpans: [{
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'scope-svc' } }] },
            scopeSpans: [
              {
                scope: { name: 'otel-pg', version: '0.51.0' },
                spans: [{ traceId, spanId: '1'.repeat(16), name: 'query', startTimeUnixNano: String(now), endTimeUnixNano: String(now + 1000000) }],
              },
              {
                spans: [{ traceId, spanId: '2'.repeat(16), name: 'bare', startTimeUnixNano: String(now + 1000), endTimeUnixNano: String(now + 2000000) }],
              },
            ],
          }],
        })
        .expect(200);

      const response = await request(app.server)
        .get(`/api/v1/traces/${traceId}/spans`)
        .set('x-api-key', apiKey)
        .expect(200);

      const byName = Object.fromEntries(response.body.spans.map((s: any) => [s.operation_name, s]));
      expect(byName.query.scope_name).toBe('otel-pg');
      expect(byName.query.scope_version).toBe('0.51.0');
      expect(byName.bare.scope_name).toBeNull();
      expect(byName.bare.scope_version).toBeNull();
      expect(response.body.total).toBe(2);
    });

    it('returns sub-millisecond durations with their fraction', async () => {
      const traceId = 'd5'.repeat(16);
      const start = BigInt(Date.now()) * 1000000n;
      await request(app.server)
        .post('/v1/otlp/traces')
        .set('x-api-key', apiKey)
        .set('Content-Type', 'application/json')
        .send({
          resourceSpans: [{
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'db-svc' } }] },
            scopeSpans: [{
              spans: [
                { traceId, spanId: '3'.repeat(16), name: 'fast query', startTimeUnixNano: String(start), endTimeUnixNano: String(start + 412_000n) },
                { traceId, spanId: '4'.repeat(16), name: 'slow query', startTimeUnixNano: String(start + 1000n), endTimeUnixNano: String(start + 1000n + 7_250_000n) },
              ],
            }],
          }],
        })
        .expect(200);

      const response = await request(app.server)
        .get(`/api/v1/traces/${traceId}/spans`)
        .set('x-api-key', apiKey)
        .expect(200);

      const byName = Object.fromEntries(response.body.spans.map((s: any) => [s.operation_name, s.duration_ms]));
      expect(byName).toEqual({ 'fast query': 0.412, 'slow query': 7.25 });
    });

    describe('a trace across projects', () => {
      async function seedDistributedTrace() {
        const api = await createTestProject({ name: 'Prod - API', organizationId: context.organization.id, userId: context.user.id });
        const foreign = await createTestContext();
        const traceId = crypto.randomBytes(16).toString('hex');
        const t0 = new Date(Date.now() - 60_000);
        await createTestSpan({ projectId: context.project.id, organizationId: context.organization.id, traceId, spanId: 'aa00000000000001', serviceName: 'web', operationName: 'GET /checkout', kind: 'CLIENT', startTime: t0, durationMs: 300 });
        await createTestSpan({ projectId: api.id, organizationId: context.organization.id, traceId, spanId: 'bb00000000000001', parentSpanId: 'aa00000000000001', serviceName: 'api', operationName: 'POST /orders', kind: 'SERVER', startTime: new Date(t0.getTime() + 20), durationMs: 200 });
        await createTestSpan({ projectId: foreign.project.id, organizationId: foreign.organization.id, traceId, spanId: 'cc00000000000001', serviceName: 'crawler', startTime: new Date(t0.getTime() + 30) });
        await createTestTrace({ projectId: context.project.id, organizationId: context.organization.id, traceId, serviceName: 'web', rootServiceName: 'web', rootOperationName: 'GET /checkout', startTime: t0, durationMs: 300, spanCount: 1 });
        await createTestTrace({ projectId: api.id, organizationId: context.organization.id, traceId, serviceName: 'api', startTime: new Date(t0.getTime() + 20), durationMs: 200, spanCount: 1, error: true });
        await createTestTrace({ projectId: foreign.project.id, organizationId: foreign.organization.id, traceId, serviceName: 'crawler', startTime: new Date(t0.getTime() + 30), spanCount: 1 });
        return { api, traceId };
      }

      it('a session user reads the spans of every project of the organization, each labeled', async () => {
        const { api, traceId } = await seedDistributedTrace();
        const session = await createSession(context.user.id);

        const response = await request(app.server)
          .get(`/api/v1/traces/${traceId}/spans`)
          .query({ projectId: api.id })
          .set('Authorization', `Bearer ${session.token}`)
          .expect(200);

        expect(response.body.spans.map((s: any) => [s.span_id, s.project_id, s.project_name])).toEqual([
          ['aa00000000000001', context.project.id, context.project.name],
          ['bb00000000000001', api.id, 'Prod - API'],
        ]);
        expect(response.body.total).toBe(2);
      });

      it('the trace summary merges the projects of the organization', async () => {
        const { api, traceId } = await seedDistributedTrace();
        const session = await createSession(context.user.id);

        const response = await request(app.server)
          .get(`/api/v1/traces/${traceId}`)
          .query({ projectId: api.id })
          .set('Authorization', `Bearer ${session.token}`)
          .expect(200);

        expect(response.body).toMatchObject({
          trace_id: traceId,
          project_id: context.project.id,
          root_service_name: 'web',
          root_operation_name: 'GET /checkout',
          span_count: 2,
          error: true,
        });
      });

      it('an API key stays on its project', async () => {
        const { traceId } = await seedDistributedTrace();

        const response = await request(app.server)
          .get(`/api/v1/traces/${traceId}/spans`)
          .set('x-api-key', apiKey)
          .expect(200);

        expect(response.body.spans.map((s: any) => s.span_id)).toEqual(['aa00000000000001']);
      });

      it('the logs of the trace come from every project of the organization', async () => {
        const { api, traceId } = await seedDistributedTrace();
        const foreign = await createTestContext();
        await createTestLog({ projectId: context.project.id, trace_id: traceId, message: 'web log' });
        await createTestLog({ projectId: api.id, trace_id: traceId, message: 'api log' });
        await createTestLog({ projectId: foreign.project.id, trace_id: traceId, message: 'foreign log' });
        const session = await createSession(context.user.id);

        const response = await request(app.server)
          .get(`/api/v1/logs/trace/${traceId}`)
          .query({ projectId: context.project.id })
          .set('Authorization', `Bearer ${session.token}`)
          .expect(200);

        expect(response.body.logs.map((l: any) => l.message).sort()).toEqual(['api log', 'web log']);
      });
    });
  });

  // ==========================================================================
  // GET /api/v1/traces/services
  // ==========================================================================
  describe('GET /api/v1/traces/services', () => {
    it('should return 401 without auth', async () => {
      const response = await request(app.server)
        .get('/api/v1/traces/services')
        .expect(401);

      expect(response.body.error).toBe('Unauthorized');
    });

    it('should return empty list when no traces', async () => {
      const response = await request(app.server)
        .get('/api/v1/traces/services')
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.services).toEqual([]);
    });

    it('should return unique service names', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'service-b',
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'service-a',
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'service-a',
      });

      const response = await request(app.server)
        .get('/api/v1/traces/services')
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.services).toEqual(['service-a', 'service-b']);
    });
  });

  // ==========================================================================
  // GET /api/v1/traces/dependencies
  // ==========================================================================
  describe('GET /api/v1/traces/dependencies', () => {
    it('should return 401 without auth', async () => {
      const response = await request(app.server)
        .get('/api/v1/traces/dependencies')
        .expect(401);

      expect(response.body.error).toBe('Unauthorized');
    });

    it('should return empty graph when no dependencies', async () => {
      const response = await request(app.server)
        .get('/api/v1/traces/dependencies')
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.nodes).toEqual([]);
      expect(response.body.edges).toEqual([]);
    });

    it('should return service dependency graph', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();

      const parentSpan = await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        spanId: 'parent-span',
        serviceName: 'gateway',
        startTime: now,
      });

      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        parentSpanId: parentSpan.span_id,
        serviceName: 'backend',
        startTime: new Date(now.getTime() + 10),
      });

      const response = await request(app.server)
        .get('/api/v1/traces/dependencies')
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.nodes).toHaveLength(2);
      expect(response.body.edges).toHaveLength(1);
      expect(response.body.edges[0]).toMatchObject({
        source: 'gateway',
        target: 'backend',
        callCount: 1,
      });
    });

    it('should filter by time range', async () => {
      const now = new Date();

      const response = await request(app.server)
        .get('/api/v1/traces/dependencies')
        .query({
          from: new Date(now.getTime() - 1000).toISOString(),
          to: new Date(now.getTime() + 1000).toISOString(),
        })
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.nodes).toEqual([]);
      expect(response.body.edges).toEqual([]);
    });
  });

  // ==========================================================================
  // GET /api/v1/traces/stats
  // ==========================================================================
  describe('GET /api/v1/traces/stats', () => {
    it('should return 401 without auth', async () => {
      const response = await request(app.server)
        .get('/api/v1/traces/stats')
        .expect(401);

      expect(response.body.error).toBe('Unauthorized');
    });

    it('should return zeros when no traces', async () => {
      const response = await request(app.server)
        .get('/api/v1/traces/stats')
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.total_traces).toBe(0);
      expect(response.body.total_spans).toBe(0);
      expect(response.body.error_count).toBe(0);
      // error_rate may be NaN (serialized as null), 0, or undefined when total_traces is 0
      expect(
        response.body.error_rate === null ||
        response.body.error_rate === 0 ||
        response.body.error_rate === undefined ||
        Number.isNaN(response.body.error_rate)
      ).toBe(true);
    });

    it('should return calculated stats', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        durationMs: 100,
        spanCount: 5,
        error: false,
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        durationMs: 200,
        spanCount: 3,
        error: true,
      });

      const response = await request(app.server)
        .get('/api/v1/traces/stats')
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.total_traces).toBe(2);
      expect(response.body.total_spans).toBe(8);
      expect(response.body.avg_duration_ms).toBe(150);
      expect(response.body.max_duration_ms).toBe(200);
      expect(response.body.error_count).toBe(1);
      expect(response.body.error_rate).toBe(0.5);
    });

    it('should filter by time range', async () => {
      const now = new Date();

      const response = await request(app.server)
        .get('/api/v1/traces/stats')
        .query({
          from: new Date(now.getTime() - 1000).toISOString(),
          to: new Date(now.getTime() + 1000).toISOString(),
        })
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.total_traces).toBe(0);
    });

    it('keeps its numbers and its shape with no filter, a service and an operation', async () => {
      const startTime = new Date(Date.now() - 60_000);
      const seed = (over: Parameters<typeof createTestTrace>[0]) =>
        createTestTrace({ projectId: context.project.id, organizationId: context.organization.id, startTime, ...over });
      await seed({ serviceName: 'api', durationMs: 100, spanCount: 3 });
      const t2 = await seed({ serviceName: 'api', durationMs: 301, spanCount: 5, error: true });
      // Root service `api`, own service `worker`: `service` filters by the own service.
      await seed({ serviceName: 'worker', rootServiceName: 'api', durationMs: 2000, spanCount: 10, error: true });
      await seed({ serviceName: 'web', durationMs: 10, spanCount: 1 });
      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: t2.trace_id,
        serviceName: 'api',
        operationName: 'db.query',
        kind: 'CLIENT',
        startTime,
        durationMs: 10,
      });
      const stats = async (query: Record<string, string>) => {
        const res = await request(app.server).get('/api/v1/traces/stats').query(query).set('x-api-key', apiKey).expect(200);
        expect(Object.keys(res.body).sort()).toEqual([
          'avg_duration_ms', 'error_count', 'error_rate', 'max_duration_ms', 'p95_duration_ms', 'total_spans', 'total_traces',
        ]);
        const { p95_duration_ms: _p95, ...base } = res.body;
        return base;
      };

      expect(await stats({})).toEqual({
        total_traces: 4, total_spans: 19, avg_duration_ms: 603, max_duration_ms: 2000, error_count: 2, error_rate: 0.5,
      });
      expect(await stats({ service: 'api' })).toEqual({
        total_traces: 2, total_spans: 8, avg_duration_ms: 201, max_duration_ms: 301, error_count: 1, error_rate: 0.5,
      });
      expect(await stats({ operation: 'db.query' })).toEqual({
        total_traces: 1, total_spans: 5, avg_duration_ms: 301, max_duration_ms: 301, error_count: 1, error_rate: 1,
      });
      expect(await stats({ operation: 'db.query', service: 'web' })).toEqual({
        total_traces: 0, total_spans: 0, avg_duration_ms: 0, max_duration_ms: 0, error_count: 0, error_rate: 0,
      });
    });
  });

  // ==========================================================================
  // GET /api/v1/traces/service-map
  // ==========================================================================
  describe('GET /api/v1/traces/service-map', () => {
    it('should return 401 without auth', async () => {
      const response = await request(app.server)
        .get('/api/v1/traces/service-map')
        .expect(401);

      expect(response.body.error).toBe('Unauthorized');
    });

    it('should return empty graph when no data', async () => {
      const response = await request(app.server)
        .get('/api/v1/traces/service-map')
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.nodes).toEqual([]);
      expect(response.body.edges).toEqual([]);
    });

    it('should return enriched service map with span dependencies', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();

      const parentSpan = await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        spanId: 'route-parent',
        serviceName: 'web-app',
        startTime: now,
      });

      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        parentSpanId: parentSpan.span_id,
        serviceName: 'api-server',
        startTime: new Date(now.getTime() + 10),
      });

      const response = await request(app.server)
        .get('/api/v1/traces/service-map')
        .query({
          from: new Date(now.getTime() - 5000).toISOString(),
          to: new Date(now.getTime() + 5000).toISOString(),
        })
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.nodes).toHaveLength(2);
      expect(response.body.edges).toHaveLength(1);

      // Verify enriched node structure
      const webNode = response.body.nodes.find((n: any) => n.name === 'web-app');
      expect(webNode).toBeDefined();
      expect(webNode.id).toBe('web-app');
      expect(typeof webNode.callCount).toBe('number');
      expect(typeof webNode.errorRate).toBe('number');
      expect(typeof webNode.avgLatencyMs).toBe('number');
      expect(typeof webNode.totalCalls).toBe('number');

      // Verify enriched edge structure
      expect(response.body.edges[0]).toMatchObject({
        source: 'web-app',
        target: 'api-server',
        callCount: 1,
        type: 'span',
      });
    });

    it('should filter by time range', async () => {
      const now = new Date();
      const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);

      // Old data
      const oldTraceId = crypto.randomBytes(16).toString('hex');
      const oldParent = await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: oldTraceId,
        spanId: 'route-old-p',
        serviceName: 'old-a',
        startTime: yesterday,
      });
      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: oldTraceId,
        parentSpanId: oldParent.span_id,
        serviceName: 'old-b',
        startTime: yesterday,
      });

      // Query recent window only
      const response = await request(app.server)
        .get('/api/v1/traces/service-map')
        .query({
          from: new Date(now.getTime() - 1000).toISOString(),
          to: new Date(now.getTime() + 1000).toISOString(),
        })
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body.nodes).toEqual([]);
      expect(response.body.edges).toEqual([]);
    });

    it('should return service map without time range (defaults)', async () => {
      const response = await request(app.server)
        .get('/api/v1/traces/service-map')
        .set('x-api-key', apiKey)
        .expect(200);

      expect(response.body).toHaveProperty('nodes');
      expect(response.body).toHaveProperty('edges');
      expect(Array.isArray(response.body.nodes)).toBe(true);
      expect(Array.isArray(response.body.edges)).toBe(true);
    });

    it('should work with session auth', async () => {
      const session = await createSession(context.user.id);

      const response = await request(app.server)
        .get('/api/v1/traces/service-map')
        .query({ projectId: context.project.id })
        .set('Authorization', `Bearer ${session.token}`)
        .expect(200);

      expect(response.body.nodes).toEqual([]);
      expect(response.body.edges).toEqual([]);
    });

    it('should return 403 for unauthorized project via session', async () => {
      const otherContext = await createTestContext();
      const session = await createSession(context.user.id);

      const response = await request(app.server)
        .get('/api/v1/traces/service-map')
        .query({ projectId: otherContext.project.id })
        .set('Authorization', `Bearer ${session.token}`)
        .expect(403);

      expect(response.body.error).toContain('Access denied');
    });
  });

  // ==========================================================================
  // Session auth coverage for existing routes
  // ==========================================================================
  describe('Session auth - project access control', () => {
    it('GET /api/v1/traces should work with session auth', async () => {
      const session = await createSession(context.user.id);

      const response = await request(app.server)
        .get('/api/v1/traces')
        .query({ projectId: context.project.id })
        .set('Authorization', `Bearer ${session.token}`)
        .expect(200);

      expect(response.body.traces).toEqual([]);
    });

    it('GET /api/v1/traces should return 403 for unauthorized project', async () => {
      const otherContext = await createTestContext();
      const session = await createSession(context.user.id);

      const response = await request(app.server)
        .get('/api/v1/traces')
        .query({ projectId: otherContext.project.id })
        .set('Authorization', `Bearer ${session.token}`)
        .expect(403);

      expect(response.body.error).toContain('Access denied');
    });

    it('GET /api/v1/traces/:traceId should return 403 for unauthorized project', async () => {
      const otherContext = await createTestContext();
      const session = await createSession(context.user.id);

      const response = await request(app.server)
        .get('/api/v1/traces/some-trace')
        .query({ projectId: otherContext.project.id })
        .set('Authorization', `Bearer ${session.token}`)
        .expect(403);

      expect(response.body.error).toContain('Access denied');
    });

    it('GET /api/v1/traces/:traceId/spans should return 403 for unauthorized project', async () => {
      const otherContext = await createTestContext();
      const session = await createSession(context.user.id);

      const response = await request(app.server)
        .get('/api/v1/traces/some-trace/spans')
        .query({ projectId: otherContext.project.id })
        .set('Authorization', `Bearer ${session.token}`)
        .expect(403);

      expect(response.body.error).toContain('Access denied');
    });

    it('GET /api/v1/traces/services should return 403 for unauthorized project', async () => {
      const otherContext = await createTestContext();
      const session = await createSession(context.user.id);

      const response = await request(app.server)
        .get('/api/v1/traces/services')
        .query({ projectId: otherContext.project.id })
        .set('Authorization', `Bearer ${session.token}`)
        .expect(403);

      expect(response.body.error).toContain('Access denied');
    });

    it('GET /api/v1/traces/dependencies should return 403 for unauthorized project', async () => {
      const otherContext = await createTestContext();
      const session = await createSession(context.user.id);

      const response = await request(app.server)
        .get('/api/v1/traces/dependencies')
        .query({ projectId: otherContext.project.id })
        .set('Authorization', `Bearer ${session.token}`)
        .expect(403);

      expect(response.body.error).toContain('Access denied');
    });

    it('GET /api/v1/traces/stats should return 403 for unauthorized project', async () => {
      const otherContext = await createTestContext();
      const session = await createSession(context.user.id);

      const response = await request(app.server)
        .get('/api/v1/traces/stats')
        .query({ projectId: otherContext.project.id })
        .set('Authorization', `Bearer ${session.token}`)
        .expect(403);

      expect(response.body.error).toContain('Access denied');
    });

    it('GET /api/v1/traces/stats should work with session auth', async () => {
      const session = await createSession(context.user.id);

      const response = await request(app.server)
        .get('/api/v1/traces/stats')
        .query({ projectId: context.project.id })
        .set('Authorization', `Bearer ${session.token}`)
        .expect(200);

      expect(response.body.total_traces).toBe(0);
    });
  });
});

// ============================================================================
// W4: operations, latency histogram, list params
// ============================================================================
describe('Traces APM routes', () => {
  let app: any;
  let context: Awaited<ReturnType<typeof createTestContext>>;
  let apiKey: string;

  beforeEach(async () => {
    if (!app) {
      app = await build();
      await app.ready();
    }
    context = await createTestContext();
    apiKey = context.apiKey.plainKey;
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  async function seedEntrySpan(over: {
    service?: string;
    operation: string;
    durationMs: number;
    statusCode?: 'OK' | 'ERROR';
    attributes?: Record<string, unknown>;
  }) {
    const startTime = new Date(Date.now() - 60_000);
    const trace = await createTestTrace({
      projectId: context.project.id,
      organizationId: context.organization.id,
      serviceName: over.service ?? 'api',
      rootServiceName: over.service ?? 'api',
      rootOperationName: over.operation,
      startTime,
      durationMs: over.durationMs,
    });
    await createTestSpan({
      projectId: context.project.id,
      organizationId: context.organization.id,
      traceId: trace.trace_id,
      serviceName: over.service ?? 'api',
      operationName: over.operation,
      kind: 'SERVER',
      statusCode: over.statusCode ?? 'OK',
      startTime,
      durationMs: over.durationMs,
      attributes: over.attributes ?? null,
    });
    return trace;
  }

  describe('GET /api/v1/traces/operations', () => {
    it('returns 401 without auth', async () => {
      await request(app.server).get('/api/v1/traces/operations').expect(401);
    });

    it('maps a query timeout to 504', async () => {
      vi.spyOn(tracesService, 'getOperations').mockRejectedValueOnce(new QueryTimeoutError(30_000));
      const res = await request(app.server).get('/api/v1/traces/operations').set('x-api-key', apiKey).expect(504);
      expect(res.body.error).toContain('took too long');
    });

    it('returns 400 without projectId', async () => {
      const session = await createSession(context.user.id);
      const res = await request(app.server)
        .get('/api/v1/traces/operations')
        .set('Authorization', `Bearer ${session.token}`)
        .expect(400);
      expect(res.body.error).toContain('projectId');
    });

    it('returns operations sorted by p95 desc for seeded SERVER spans', async () => {
      await seedEntrySpan({ operation: 'GET /fast', durationMs: 20 });
      await seedEntrySpan({ operation: 'GET /slow', durationMs: 900, statusCode: 'ERROR' });
      await seedEntrySpan({ operation: 'GET /mid', durationMs: 200 });

      const res = await request(app.server)
        .get('/api/v1/traces/operations')
        .set('x-api-key', apiKey)
        .expect(200);

      expect(res.body.operations.map((o: any) => o.operation)).toEqual(['GET /slow', 'GET /mid', 'GET /fast']);
      const slow = res.body.operations[0];
      expect(slow.count).toBe(1);
      expect(slow.errorCount).toBe(1);
      expect(slow.errorRate).toBe(1);
      expect(slow.throughputPerMin).toBeGreaterThan(0);
      expect(res.body.operations[2].errorRate).toBe(0);
    });

    it('filters by service', async () => {
      await seedEntrySpan({ service: 'api', operation: 'GET /a', durationMs: 50 });
      await seedEntrySpan({ service: 'worker', operation: 'job', durationMs: 70 });

      const res = await request(app.server)
        .get('/api/v1/traces/operations')
        .query({ service: 'worker' })
        .set('x-api-key', apiKey)
        .expect(200);

      expect(res.body.operations).toHaveLength(1);
      expect(res.body.operations[0].service).toBe('worker');
    });

    it('operation matches the exact name and kinds=all includes non-entry spans', async () => {
      await seedEntrySpan({ service: 'api', operation: 'GET /a', durationMs: 50 });
      await seedEntrySpan({ service: 'api', operation: 'GET /ab', durationMs: 60 });
      const startTime = new Date(Date.now() - 60_000);
      const trace = await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'api',
        rootServiceName: 'api',
        rootOperationName: 'SELECT orders',
        startTime,
        durationMs: 15,
      });
      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: trace.trace_id,
        serviceName: 'api',
        operationName: 'SELECT orders',
        kind: 'CLIENT',
        startTime,
        durationMs: 15,
      });

      const exact = await request(app.server)
        .get('/api/v1/traces/operations')
        .query({ operation: 'GET /a', service: 'api', kinds: 'all' })
        .set('x-api-key', apiKey)
        .expect(200);
      expect(exact.body.operations.map((o: any) => o.operation)).toEqual(['GET /a']);

      const client = await request(app.server)
        .get('/api/v1/traces/operations')
        .query({ operation: 'SELECT orders', service: 'api', kinds: 'all' })
        .set('x-api-key', apiKey)
        .expect(200);
      expect(client.body.operations.map((o: any) => o.operation)).toEqual(['SELECT orders']);

      const entryOnly = await request(app.server)
        .get('/api/v1/traces/operations')
        .query({ operation: 'SELECT orders', service: 'api' })
        .set('x-api-key', apiKey)
        .expect(200);
      expect(entryOnly.body.operations).toEqual([]);
    });

    it('kinds=all includes spans stored without a kind', async () => {
      await seedEntrySpan({ service: 'api', operation: 'GET /a', durationMs: 50 });
      const startTime = new Date(Date.now() - 60_000);
      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        parentSpanId: 'aaaaaaaaaaaaaaaa',
        serviceName: 'api',
        operationName: 'cache get',
        startTime,
        durationMs: 4,
      });

      const res = await request(app.server)
        .get('/api/v1/traces/operations')
        .query({ operation: 'cache get', service: 'api', kinds: 'all' })
        .set('x-api-key', apiKey)
        .expect(200);
      expect(res.body.operations.map((o: any) => o.operation)).toEqual(['cache get']);
      expect(res.body.operations[0].count).toBe(1);
    });

    it('returns 400 for an operation longer than 500 characters or an unknown kinds value', async () => {
      await request(app.server)
        .get('/api/v1/traces/operations')
        .query({ operation: 'x'.repeat(501) })
        .set('x-api-key', apiKey)
        .expect(400);
      await request(app.server)
        .get('/api/v1/traces/operations')
        .query({ kinds: 'client' })
        .set('x-api-key', apiKey)
        .expect(400);
    });

    it('returns 403 for a project of another org (session auth)', async () => {
      const other = await createTestContext();
      const session = await createSession(context.user.id);
      await request(app.server)
        .get('/api/v1/traces/operations')
        .query({ projectId: other.project.id })
        .set('Authorization', `Bearer ${session.token}`)
        .expect(403);
    });

    it('returns 400 when from is after to', async () => {
      await request(app.server)
        .get('/api/v1/traces/operations')
        .query({ from: '2026-10-22T12:00:00.000Z', to: '2026-10-22T11:00:00.000Z' })
        .set('x-api-key', apiKey)
        .expect(400);
    });
  });

  describe('GET /api/v1/traces/latency-histogram', () => {
    it('returns 401 without auth', async () => {
      await request(app.server).get('/api/v1/traces/latency-histogram').expect(401);
    });

    it('returns 403 for a project of another org (session auth)', async () => {
      const other = await createTestContext();
      const session = await createSession(context.user.id);
      await request(app.server)
        .get('/api/v1/traces/latency-histogram')
        .query({ projectId: other.project.id })
        .set('Authorization', `Bearer ${session.token}`)
        .expect(403);
    });

    it('returns bounds and counts with counts one longer than bounds', async () => {
      await seedEntrySpan({ operation: 'GET /a', durationMs: 20 });
      await seedEntrySpan({ operation: 'GET /b', durationMs: 900 });

      const res = await request(app.server)
        .get('/api/v1/traces/latency-histogram')
        .set('x-api-key', apiKey)
        .expect(200);

      expect(Array.isArray(res.body.bounds)).toBe(true);
      expect(res.body.counts).toHaveLength(res.body.bounds.length + 1);
      expect(res.body.counts.reduce((a: number, b: number) => a + b, 0)).toBe(2);
    });

    it('filters by operation', async () => {
      await seedEntrySpan({ operation: 'GET /a', durationMs: 20 });
      await seedEntrySpan({ operation: 'GET /b', durationMs: 900 });

      const res = await request(app.server)
        .get('/api/v1/traces/latency-histogram')
        .query({ operation: 'GET /b' })
        .set('x-api-key', apiKey)
        .expect(200);

      expect(res.body.counts.reduce((a: number, b: number) => a + b, 0)).toBe(1);
    });
  });

  describe('GET /api/v1/traces list params', () => {
    it('filters by operation', async () => {
      const a = await seedEntrySpan({ operation: 'GET /a', durationMs: 20 });
      await seedEntrySpan({ operation: 'GET /b', durationMs: 30 });

      const res = await request(app.server)
        .get('/api/v1/traces')
        .query({ operation: 'GET /a' })
        .set('x-api-key', apiKey)
        .expect(200);

      expect(res.body.traces.map((t: any) => t.trace_id)).toEqual([a.trace_id]);
    });

    it('sorts by duration asc and desc', async () => {
      await seedEntrySpan({ operation: 'a', durationMs: 300 });
      await seedEntrySpan({ operation: 'b', durationMs: 100 });
      await seedEntrySpan({ operation: 'c', durationMs: 200 });

      const asc = await request(app.server)
        .get('/api/v1/traces')
        .query({ sortBy: 'duration', sortOrder: 'asc' })
        .set('x-api-key', apiKey)
        .expect(200);
      expect(asc.body.traces.map((t: any) => t.duration_ms)).toEqual([100, 200, 300]);

      const desc = await request(app.server)
        .get('/api/v1/traces')
        .query({ sortBy: 'duration', sortOrder: 'desc' })
        .set('x-api-key', apiKey)
        .expect(200);
      expect(desc.body.traces.map((t: any) => t.duration_ms)).toEqual([300, 200, 100]);
    });

    it('filters by attr http.method:GET', async () => {
      const get = await seedEntrySpan({ operation: 'a', durationMs: 20, attributes: { 'http.method': 'GET' } });
      await seedEntrySpan({ operation: 'b', durationMs: 20, attributes: { 'http.method': 'POST' } });

      const res = await request(app.server)
        .get('/api/v1/traces')
        .query({ attr: 'http.method:GET' })
        .set('x-api-key', apiKey)
        .expect(200);

      expect(res.body.traces.map((t: any) => t.trace_id)).toEqual([get.trace_id]);
    });

    it('returns 400 with position for attr "timeout"', async () => {
      const res = await request(app.server)
        .get('/api/v1/traces')
        .query({ attr: 'timeout' })
        .set('x-api-key', apiKey)
        .expect(400);

      expect(typeof res.body.error).toBe('string');
      expect(res.body.position).toBe(0);
    });

    it('passes duration and span count comparisons to the reservoir', async () => {
      const spy = vi.spyOn(reservoir, 'queryTraces').mockResolvedValueOnce({ traces: [], total: 0 } as never);
      await request(app.server)
        .get('/api/v1/traces')
        .query({ attr: 'duration:>=1.5s spans:>3 spans:<=20 http.status:>=500', minDurationMs: 10 })
        .set('x-api-key', apiKey)
        .expect(200);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          minDurationMs: 10,
          durationComparisons: [{ op: 'gte', value: 1500 }],
          spanCountComparisons: [
            { op: 'gt', value: 3 },
            { op: 'lte', value: 20 },
          ],
          attributeFilters: [expect.objectContaining({ key: 'http.status', op: 'gte', value: '500' })],
        })
      );
    });

    it('refuses a unit outside duration with its position', async () => {
      const res = await request(app.server)
        .get('/api/v1/traces')
        .query({ attr: 'http.status:>5ms' })
        .set('x-api-key', apiKey)
        .expect(400);
      expect(res.body.position).toBe(14);
    });

    it('returns 400 for sortBy=foo', async () => {
      await request(app.server)
        .get('/api/v1/traces')
        .query({ sortBy: 'foo' })
        .set('x-api-key', apiKey)
        .expect(400);
    });

    it('stats include p95_duration_ms', async () => {
      await seedEntrySpan({ operation: 'a', durationMs: 250 });

      const res = await request(app.server)
        .get('/api/v1/traces/stats')
        .set('x-api-key', apiKey)
        .expect(200);

      expect(res.body.p95_duration_ms).toBeGreaterThan(0);
    });
  });
});

// ============================================================================
// Trace list rebuild: root filters, facets, volume
// ============================================================================
describe('Traces list, facets and volume routes', () => {
  let app: any;
  let context: Awaited<ReturnType<typeof createTestContext>>;
  let apiKey: string;

  beforeEach(async () => {
    if (!app) {
      app = await build();
      await app.ready();
    }
    context = await createTestContext();
    apiKey = context.apiKey.plainKey;
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  const seed = (overrides: Parameters<typeof createTestTrace>[0] = {}) =>
    createTestTrace({
      projectId: context.project.id,
      organizationId: context.organization.id,
      ...overrides,
    });

  const get = (path: string, query: string = '') =>
    request(app.server).get(`${path}${query ? `?${query}` : ''}`).set('x-api-key', apiKey);

  describe('GET /api/v1/traces limit and root filters', () => {
    it('accepts limit 200', async () => {
      await get('/api/v1/traces', 'limit=200').expect(200);
    });

    it('rejects limit 201', async () => {
      await get('/api/v1/traces', 'limit=201').expect(400);
    });

    it('rootService matches by root service, and by own service when the root is unknown', async () => {
      await seed({ traceId: 'a'.repeat(32), serviceName: 'worker', rootServiceName: 'api' });
      await seed({ traceId: 'b'.repeat(32), serviceName: 'api', rootServiceName: null });
      await seed({ traceId: 'c'.repeat(32), serviceName: 'api', rootServiceName: 'other' });

      const res = await get('/api/v1/traces', 'rootService=api').expect(200);
      const ids = res.body.traces.map((t: any) => t.trace_id).sort();
      expect(ids).toEqual(['a'.repeat(32), 'b'.repeat(32)]);
    });

    it('rootService=a%2Cb is one value, not split on commas', async () => {
      await seed({ traceId: 'a'.repeat(32), rootServiceName: 'a,b' });
      await seed({ traceId: 'b'.repeat(32), rootServiceName: 'a' });
      await seed({ traceId: 'c'.repeat(32), rootServiceName: 'b' });

      const res = await get('/api/v1/traces', 'rootService=a%2Cb').expect(200);
      expect(res.body.traces.map((t: any) => t.trace_id)).toEqual(['a'.repeat(32)]);
    });

    it('a repeated rootService key matches either value', async () => {
      await seed({ traceId: 'a'.repeat(32), rootServiceName: 'a' });
      await seed({ traceId: 'b'.repeat(32), rootServiceName: 'b' });
      await seed({ traceId: 'c'.repeat(32), rootServiceName: 'c' });

      const res = await get('/api/v1/traces', 'rootService=a&rootService=b').expect(200);
      expect(res.body.traces.map((t: any) => t.trace_id).sort()).toEqual(['a'.repeat(32), 'b'.repeat(32)]);
    });

    it('a repeated service key works like the CSV form', async () => {
      await seed({ traceId: 'a'.repeat(32), serviceName: 'svc-a' });
      await seed({ traceId: 'b'.repeat(32), serviceName: 'svc-b' });
      await seed({ traceId: 'c'.repeat(32), serviceName: 'svc-c' });

      const res = await get('/api/v1/traces', 'service=svc-a&service=svc-b').expect(200);
      expect(res.body.traces.map((t: any) => t.service_name).sort()).toEqual(['svc-a', 'svc-b']);
    });

    it('operationExact matches only the root operation, with no wildcard handling', async () => {
      await seed({ traceId: 'a'.repeat(32), rootOperationName: 'GET /users' });
      await seed({ traceId: 'b'.repeat(32), rootOperationName: 'GET /users/42' });

      const exact = await get('/api/v1/traces', `operationExact=${encodeURIComponent('GET /users')}`).expect(200);
      expect(exact.body.traces.map((t: any) => t.trace_id)).toEqual(['a'.repeat(32)]);

      const wildcard = await get('/api/v1/traces', `operationExact=${encodeURIComponent('GET /user%')}`).expect(200);
      expect(wildcard.body.traces).toEqual([]);
    });

    it('operationExact matches an operation full of special characters exactly', async () => {
      const op = "GET /a_b%c\\d'e\"f [x] (y) *";
      await seed({ traceId: 'a'.repeat(32), rootOperationName: op });
      await seed({ traceId: 'b'.repeat(32), rootOperationName: 'GET /aXb' });

      const res = await get('/api/v1/traces', `operationExact=${encodeURIComponent(op)}`).expect(200);
      expect(res.body.traces.map((t: any) => t.trace_id)).toEqual(['a'.repeat(32)]);
    });

    it('rejects operationExact longer than 500 characters', async () => {
      await get('/api/v1/traces', `operationExact=${'x'.repeat(501)}`).expect(400);
    });
  });

  describe('trace reads at the time limit', () => {
    it('the list, facets and volume answer 504 when the database stops the query', async () => {
      const options = (reservoir as any).engine.options as { analyticsTimeoutMs?: number };
      const before = options.analyticsTimeoutMs;
      options.analyticsTimeoutMs = 200;
      const to = new Date();
      const query = { from: new Date(to.getTime() - 3_600_000).toISOString(), to: to.toISOString() };
      try {
        // A locked table: the query waits until the limit ends it.
        await db.transaction().execute(async (trx) => {
          await sql`LOCK TABLE traces IN ACCESS EXCLUSIVE MODE`.execute(trx);
          for (const path of ['', '/facets', '/volume']) {
            const res = await request(app.server).get(`/api/v1/traces${path}`).query(query).set('x-api-key', apiKey);
            expect([path, res.status]).toEqual([path, 504]);
            expect(res.body.error).toContain('took too long');
          }
        });
      } finally {
        options.analyticsTimeoutMs = before;
      }
    });
  });

  describe('GET /api/v1/traces/stream filters', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('a poll that hits the time limit does not end the stream', async () => {
      const list = tracesService.listTraces.bind(tracesService);
      let timedOut = 0;
      vi.spyOn(tracesService, 'listTraces').mockImplementation(async (query) => {
        if (query.projectId === context.project.id && timedOut++ === 0) throw new QueryTimeoutError(30_000);
        return list(query);
      });
      const text = await collect('', 2700, async () => {
        await seed({ traceId: '5'.repeat(32), rootServiceName: 'api', rootOperationName: 'GET /a', durationMs: 5, startTime: new Date(Date.now() + 50) });
      });
      expect(timedOut).toBeGreaterThan(1);
      expect(text).toContain('5'.repeat(32));
    });

    /** Opens the stream, runs `during` once connected and returns every frame received in `ms`. */
    async function collect(query: string, ms: number, during?: () => Promise<void>): Promise<string> {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/traces/stream?projectId=${context.project.id}${query}`,
        headers: { 'x-api-key': apiKey },
        payloadAsStream: true,
      });
      expect(res.statusCode).toBe(200);
      const stream = res.stream();
      let text = '';
      stream.on('data', (b: Buffer) => {
        text += b.toString('utf8');
      });
      if (during) await during();
      await new Promise((r) => setTimeout(r, ms));
      stream.destroy();
      return text;
    }

    it('accepts rootService', async () => {
      const text = await collect('&rootService=api', 100);
      expect(text).toContain('"type":"connected"');
    });

    it('passes every list filter on to the query, rootService verbatim', async () => {
      const spy = vi.spyOn(tracesService, 'listTraces');
      await collect(
        '&rootService=a%2Cb&rootService=web&minDurationMs=200&maxDurationMs=900&operationExact=GET%20%2Fx&error=true',
        1400,
      );
      // A stream of an earlier test can still be polling; look at the calls of this one.
      const mine = spy.mock.calls.map((c) => c[0]).find((q) => q.projectId === context.project.id);
      expect(mine).toEqual(
        expect.objectContaining({
          projectId: context.project.id,
          rootService: ['a,b', 'web'],
          minDurationMs: 200,
          maxDurationMs: 900,
          operationExact: 'GET /x',
          error: true,
        }),
      );
    });

    it('streams only the traces the filters match', async () => {
      const startTime = () => new Date(Date.now() + 50);
      const text = await collect(
        '&rootService=api&minDurationMs=200&operationExact=GET%20%2Fa&error=false',
        1700,
        async () => {
          await seed({ traceId: '1'.repeat(32), rootServiceName: 'api', rootOperationName: 'GET /a', durationMs: 500, startTime: startTime() });
          await seed({ traceId: '2'.repeat(32), rootServiceName: 'other', rootOperationName: 'GET /a', durationMs: 500, startTime: startTime() });
          await seed({ traceId: '3'.repeat(32), rootServiceName: 'api', rootOperationName: 'GET /a', durationMs: 50, startTime: startTime() });
          await seed({ traceId: '4'.repeat(32), rootServiceName: 'api', rootOperationName: 'GET /b', durationMs: 500, startTime: startTime() });
        },
      );
      expect(text).toContain('1'.repeat(32));
      expect(text).not.toContain('2'.repeat(32));
      expect(text).not.toContain('3'.repeat(32));
      expect(text).not.toContain('4'.repeat(32));
    });

    it('rejects a project the session user cannot reach with the same 403 as the list', async () => {
      const other = await createTestContext();
      const session = await createSession(context.user.id);
      await request(app.server)
        .get('/api/v1/traces/stream')
        .query({ projectId: other.project.id, rootService: 'api' })
        .set('Authorization', `Bearer ${session.token}`)
        .expect(403);
    });
  });

  describe('GET /api/v1/traces/facets', () => {
    it('returns zeros and empty arrays for a project without traces', async () => {
      const res = await get('/api/v1/traces/facets').expect(200);
      expect(res.body).toEqual({ status: { error: 0, ok: 0 }, services: [], operations: [] });
    });

    it('counts status, root services and root operations', async () => {
      await seed({ rootServiceName: 'api', rootOperationName: 'GET /a', error: true });
      await seed({ rootServiceName: 'api', rootOperationName: 'GET /a' });
      await seed({ rootServiceName: 'api', rootOperationName: 'GET /b' });
      await seed({ rootServiceName: 'db', rootOperationName: 'GET /b' });

      const res = await get('/api/v1/traces/facets').expect(200);
      expect(res.body.status).toEqual({ error: 1, ok: 3 });
      expect(res.body.services).toEqual([
        { value: 'api', count: 3 },
        { value: 'db', count: 1 },
      ]);
      expect(res.body.operations).toEqual([
        { value: 'GET /a', count: 2 },
        { value: 'GET /b', count: 2 },
      ]);
    });

    it('a facet ignores its own filter and respects the others', async () => {
      await seed({ rootServiceName: 'api', rootOperationName: 'GET /a', error: true });
      await seed({ rootServiceName: 'api', rootOperationName: 'GET /b' });
      await seed({ rootServiceName: 'db', rootOperationName: 'GET /b' });

      const res = await get('/api/v1/traces/facets', 'rootService=api&operationExact=GET%20%2Fb').expect(200);
      // services ignore rootService but keep operationExact
      expect(res.body.services).toEqual([
        { value: 'api', count: 1 },
        { value: 'db', count: 1 },
      ]);
      // operations ignore operationExact but keep rootService
      expect(res.body.operations).toEqual([
        { value: 'GET /a', count: 1 },
        { value: 'GET /b', count: 1 },
      ]);
      // status ignores error and keeps both root filters
      expect(res.body.status).toEqual({ error: 0, ok: 1 });
    });

    it('clamps limit 100000 to 100 values', async () => {
      for (let i = 0; i < 150; i++) {
        await seed({ rootOperationName: `op-${String(i).padStart(3, '0')}` });
      }
      const res = await get('/api/v1/traces/facets', 'limit=100000').expect(200);
      expect(res.body.operations).toHaveLength(100);
    });

    it('honors a small limit', async () => {
      await seed({ rootOperationName: 'one' });
      await seed({ rootOperationName: 'two' });
      const res = await get('/api/v1/traces/facets', 'limit=1').expect(200);
      expect(res.body.operations).toHaveLength(1);
    });

    it('is 400 for attr free text, with a position', async () => {
      const res = await get('/api/v1/traces/facets', 'attr=hello').expect(400);
      expect(typeof res.body.position).toBe('number');
    });

    it('is 401 without auth', async () => {
      await request(app.server).get('/api/v1/traces/facets').expect(401);
    });

    it('refuses a session user without access to the project', async () => {
      const other = await createTestContext();
      const session = await createSession(context.user.id);
      await request(app.server)
        .get('/api/v1/traces/facets')
        .query({ projectId: other.project.id })
        .set('Authorization', `Bearer ${session.token}`)
        .expect(403);
    });

    it('refuses an API key of another project', async () => {
      const other = await createTestContext();
      await request(app.server)
        .get('/api/v1/traces/facets')
        .query({ projectId: other.project.id })
        .set('x-api-key', apiKey)
        .expect(403);
    });
  });

  describe('GET /api/v1/traces/volume', () => {
    const hourStart = () => {
      const d = new Date();
      d.setUTCMinutes(0, 0, 0);
      return d;
    };
    const range = (from: Date, to: Date) =>
      `from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`;

    it('returns a zero filled series for an empty project with the bucket rule applied', async () => {
      const to = new Date();
      const from = new Date(to.getTime() - 24 * 3600 * 1000);
      const res = await get('/api/v1/traces/volume', range(from, to)).expect(200);

      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBeGreaterThanOrEqual(24);
      expect(res.body.length).toBeLessThanOrEqual(25);
      expect(res.body.every((b: any) => b.total === 0 && b.errors === 0)).toBe(true);
      const step = new Date(res.body[1].time).getTime() - new Date(res.body[0].time).getTime();
      expect(step).toBe(3600 * 1000);
      expect(new Date(res.body[0].time).getTime() % (3600 * 1000)).toBe(0);
    });

    it('counts totals and errors per bucket', async () => {
      const base = hourStart();
      const inBucketA = new Date(base.getTime() - 2 * 3600 * 1000 + 5 * 60 * 1000);
      const inBucketB = new Date(base.getTime() - 3600 * 1000 + 10 * 60 * 1000);
      await seed({ startTime: inBucketA });
      await seed({ startTime: new Date(inBucketA.getTime() + 1000), error: true });
      await seed({ startTime: inBucketB });

      const to = new Date();
      const from = new Date(to.getTime() - 24 * 3600 * 1000);
      const res = await get('/api/v1/traces/volume', range(from, to)).expect(200);

      const byTime = new Map<string, any>(res.body.map((b: any) => [b.time, b]));
      const a = byTime.get(new Date(base.getTime() - 2 * 3600 * 1000).toISOString());
      const b = byTime.get(new Date(base.getTime() - 3600 * 1000).toISOString());
      expect(a).toEqual({ time: expect.any(String), total: 2, errors: 1 });
      expect(b).toEqual({ time: expect.any(String), total: 1, errors: 0 });
      expect(res.body.reduce((s: number, x: any) => s + x.total, 0)).toBe(3);
    });

    it('every filter narrows the series', async () => {
      const t = new Date(Date.now() - 2 * 3600 * 1000);
      await seed({ startTime: t, serviceName: 'svc-a', rootServiceName: 'api', rootOperationName: 'GET /a', error: true, durationMs: 500 });
      await seed({ startTime: t, serviceName: 'svc-b', rootServiceName: 'db', rootOperationName: 'GET /b', durationMs: 10 });

      const to = new Date();
      const from = new Date(to.getTime() - 24 * 3600 * 1000);
      const sum = async (extra: string) => {
        const res = await get('/api/v1/traces/volume', `${range(from, to)}&${extra}`).expect(200);
        return res.body.reduce((s: number, x: any) => s + x.total, 0);
      };

      expect(await sum('rootService=api')).toBe(1);
      expect(await sum('operationExact=GET%20%2Fb')).toBe(1);
      expect(await sum('service=svc-a')).toBe(1);
      expect(await sum('error=true')).toBe(1);
      expect(await sum('error=false')).toBe(1);
      expect(await sum('minDurationMs=100')).toBe(1);
      expect(await sum('maxDurationMs=100')).toBe(1);
      expect(await sum('rootService=nobody')).toBe(0);
    });

    it('is 400 when from is missing', async () => {
      await get('/api/v1/traces/volume', `to=${encodeURIComponent(new Date().toISOString())}`).expect(400);
    });

    it('is 400 when to is missing', async () => {
      await get('/api/v1/traces/volume', `from=${encodeURIComponent(new Date().toISOString())}`).expect(400);
    });

    it('is 400 when from is after to', async () => {
      const to = new Date();
      const from = new Date(to.getTime() + 3600 * 1000);
      await get('/api/v1/traces/volume', range(from, to)).expect(400);
    });

    it('is 400 when the range needs more than 1000 buckets', async () => {
      const to = new Date();
      const from = new Date(to.getTime() - 5 * 365 * 24 * 3600 * 1000);
      const res = await get('/api/v1/traces/volume', range(from, to)).expect(400);
      expect(res.body.error).toMatch(/bucket/i);
    });

    it('is 400 for attr free text', async () => {
      const to = new Date();
      const from = new Date(to.getTime() - 3600 * 1000);
      await get('/api/v1/traces/volume', `${range(from, to)}&attr=hello`).expect(400);
    });

    it('is 401 without auth', async () => {
      const to = new Date();
      const from = new Date(to.getTime() - 3600 * 1000);
      await request(app.server).get(`/api/v1/traces/volume?${range(from, to)}`).expect(401);
    });

    it('refuses a session user without access to the project', async () => {
      const other = await createTestContext();
      const session = await createSession(context.user.id);
      const to = new Date();
      const from = new Date(to.getTime() - 3600 * 1000);
      await request(app.server)
        .get(`/api/v1/traces/volume?${range(from, to)}&projectId=${other.project.id}`)
        .set('Authorization', `Bearer ${session.token}`)
        .expect(403);
    });

    it('refuses an API key of another project', async () => {
      const other = await createTestContext();
      const to = new Date();
      const from = new Date(to.getTime() - 3600 * 1000);
      await request(app.server)
        .get(`/api/v1/traces/volume?${range(from, to)}&projectId=${other.project.id}`)
        .set('x-api-key', apiKey)
        .expect(403);
    });
  });
});
