import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../server.js';
import { truncateAllTables, createTestTrace, createTestSpan } from '../helpers/index.js';
import { createIsolatedTenants } from './helpers.js';

describe('Tenant isolation - traces API', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await build();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAllTables();
  });

  // ---------------------------------------------------------------------------
  // GET /api/v1/traces
  // ---------------------------------------------------------------------------
  describe('GET /api/v1/traces', () => {
    it('org B api key returns only its own traces', async () => {
      const t = await createIsolatedTenants();
      const a1Id = t.orgA.projects[0].id;
      const b1Id = t.orgB.projects[0].id;
      const b1Key = t.orgB.projects[0].apiKey.key;

      const traceA = await createTestTrace({ projectId: a1Id, serviceName: 'svc-a1' });
      const traceB = await createTestTrace({ projectId: b1Id, serviceName: 'svc-b1' });

      const res = await request(app.server)
        .get('/api/v1/traces')
        .query({ projectId: b1Id })
        .set('x-api-key', b1Key)
        .expect(200);

      const ids: string[] = res.body.traces.map((t: any) => t.trace_id);
      expect(ids).toContain(traceB.trace_id);
      expect(ids).not.toContain(traceA.trace_id);
    });

    it('api key for A1 cannot read A2 traces (same org, different project)', async () => {
      const t = await createIsolatedTenants();
      const a2Id = t.orgA.projects[1].id;
      const a1Key = t.orgA.projects[0].apiKey.key;

      const traceA2 = await createTestTrace({ projectId: a2Id, serviceName: 'svc-a2' });

      const res = await request(app.server)
        .get('/api/v1/traces')
        .query({ projectId: a2Id })
        .set('x-api-key', a1Key);

      if (res.status === 200) {
        const ids: string[] = res.body.traces.map((t: any) => t.trace_id);
        expect(ids).not.toContain(traceA2.trace_id);
      } else {
        expect([401, 403]).toContain(res.status);
      }
    });

    it('api key for org B cannot read org A traces', async () => {
      const t = await createIsolatedTenants();
      const a1Id = t.orgA.projects[0].id;
      const b1Key = t.orgB.projects[0].apiKey.key;

      const traceA = await createTestTrace({ projectId: a1Id, serviceName: 'svc-a1' });

      const res = await request(app.server)
        .get('/api/v1/traces')
        .query({ projectId: a1Id })
        .set('x-api-key', b1Key);

      if (res.status === 200) {
        const ids: string[] = res.body.traces.map((t: any) => t.trace_id);
        expect(ids).not.toContain(traceA.trace_id);
      } else {
        expect([401, 403]).toContain(res.status);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // GET /api/v1/traces/:traceId
  // ---------------------------------------------------------------------------
  describe('GET /api/v1/traces/:traceId', () => {
    it('api key for A1 cannot fetch a specific trace from B1', async () => {
      const t = await createIsolatedTenants();
      const a1Key = t.orgA.projects[0].apiKey.key;
      const b1Id = t.orgB.projects[0].id;

      const traceB = await createTestTrace({ projectId: b1Id, serviceName: 'svc-b1' });

      const res = await request(app.server)
        .get(`/api/v1/traces/${traceB.trace_id}`)
        .query({ projectId: b1Id })
        .set('x-api-key', a1Key);

      // Must not return the trace
      if (res.status === 200) {
        // If the route somehow returned 200, the trace body must not belong to b1
        expect(res.body.trace_id).not.toBe(traceB.trace_id);
      } else {
        expect([401, 403, 404]).toContain(res.status);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // GET /api/v1/traces/:traceId/spans
  // ---------------------------------------------------------------------------
  describe('GET /api/v1/traces/:traceId/spans', () => {
    it('api key for A1 cannot read spans from a B1 trace', async () => {
      const t = await createIsolatedTenants();
      const a1Key = t.orgA.projects[0].apiKey.key;
      const b1Id = t.orgB.projects[0].id;

      const traceB = await createTestTrace({ projectId: b1Id, serviceName: 'svc-b1' });
      const spanB = await createTestSpan({
        projectId: b1Id,
        traceId: traceB.trace_id,
        serviceName: 'svc-b1',
      });

      const res = await request(app.server)
        .get(`/api/v1/traces/${traceB.trace_id}/spans`)
        .query({ projectId: b1Id })
        .set('x-api-key', a1Key);

      if (res.status === 200) {
        const spanIds: string[] = (res.body.spans ?? []).map((s: any) => s.span_id);
        expect(spanIds).not.toContain(spanB.span_id);
      } else {
        expect([401, 403, 404]).toContain(res.status);
      }
    });

    it('api key for B1 can read its own spans', async () => {
      const t = await createIsolatedTenants();
      const b1Key = t.orgB.projects[0].apiKey.key;
      const b1Id = t.orgB.projects[0].id;

      const traceB = await createTestTrace({ projectId: b1Id, serviceName: 'svc-b1' });
      const spanB = await createTestSpan({
        projectId: b1Id,
        traceId: traceB.trace_id,
        serviceName: 'svc-b1',
      });

      const res = await request(app.server)
        .get(`/api/v1/traces/${traceB.trace_id}/spans`)
        .query({ projectId: b1Id })
        .set('x-api-key', b1Key)
        .expect(200);

      const spanIds: string[] = (res.body.spans ?? []).map((s: any) => s.span_id);
      expect(spanIds).toContain(spanB.span_id);
    });
  });
});

// ----------------------------------------------------------------------------
// W4: operations and latency histogram
// ----------------------------------------------------------------------------
describe('Tenant isolation - traces APM API', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await build();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAllTables();
  });

  describe('GET /api/v1/traces/operations', () => {
    it('org B api key cannot read org A operations', async () => {
      const t = await createIsolatedTenants();
      const a1Id = t.orgA.projects[0].id;
      const b1Key = t.orgB.projects[0].apiKey.key;

      await createTestSpan({ projectId: a1Id, serviceName: 'svc-a1', operationName: 'secret-op', kind: 'SERVER' });

      const res = await request(app.server)
        .get('/api/v1/traces/operations')
        .query({ projectId: a1Id })
        .set('x-api-key', b1Key)
        .expect(403);

      expect(JSON.stringify(res.body)).not.toContain('secret-op');
    });

    it('org B api key only sees its own operations', async () => {
      const t = await createIsolatedTenants();
      const a1Id = t.orgA.projects[0].id;
      const b1Id = t.orgB.projects[0].id;
      const b1Key = t.orgB.projects[0].apiKey.key;

      await createTestSpan({ projectId: a1Id, serviceName: 'svc-a1', operationName: 'op-a', kind: 'SERVER' });
      await createTestSpan({ projectId: b1Id, serviceName: 'svc-b1', operationName: 'op-b', kind: 'SERVER' });

      const res = await request(app.server)
        .get('/api/v1/traces/operations')
        .set('x-api-key', b1Key)
        .expect(200);

      const ops: string[] = res.body.operations.map((o: any) => o.operation);
      expect(ops).toContain('op-b');
      expect(ops).not.toContain('op-a');
    });
  });

  describe('GET /api/v1/traces/latency-histogram', () => {
    it('org B api key cannot read org A latency histogram', async () => {
      const t = await createIsolatedTenants();
      const a1Id = t.orgA.projects[0].id;
      const b1Key = t.orgB.projects[0].apiKey.key;

      await createTestSpan({ projectId: a1Id, serviceName: 'svc-a1', kind: 'SERVER' });

      await request(app.server)
        .get('/api/v1/traces/latency-histogram')
        .query({ projectId: a1Id })
        .set('x-api-key', b1Key)
        .expect(403);
    });
  });

  describe('GET /api/v1/traces/facets', () => {
    it('org B api key only sees its own project', async () => {
      const t = await createIsolatedTenants();
      const a1Id = t.orgA.projects[0].id;
      const b1Id = t.orgB.projects[0].id;
      const b1Key = t.orgB.projects[0].apiKey.key;

      await createTestTrace({ projectId: a1Id, rootServiceName: 'svc-a1', rootOperationName: 'op-a' });
      await createTestTrace({ projectId: b1Id, rootServiceName: 'svc-b1', rootOperationName: 'op-b' });

      const res = await request(app.server)
        .get('/api/v1/traces/facets')
        .set('x-api-key', b1Key)
        .expect(200);

      expect(res.body.services.map((s: any) => s.value)).toEqual(['svc-b1']);
      expect(res.body.operations.map((o: any) => o.value)).toEqual(['op-b']);
      expect(res.body.status.error + res.body.status.ok).toBe(1);
    });

    it('org B api key cannot pass the id of an org A project', async () => {
      const t = await createIsolatedTenants();
      const a1Id = t.orgA.projects[0].id;
      const b1Key = t.orgB.projects[0].apiKey.key;

      await createTestTrace({ projectId: a1Id, rootServiceName: 'svc-a1' });

      await request(app.server)
        .get('/api/v1/traces/facets')
        .query({ projectId: a1Id })
        .set('x-api-key', b1Key)
        .expect(403);
    });
  });

  describe('GET /api/v1/traces/volume', () => {
    const window = () => {
      const to = new Date();
      return { from: new Date(to.getTime() - 3600 * 1000).toISOString(), to: to.toISOString() };
    };

    it('org B api key only counts its own project', async () => {
      const t = await createIsolatedTenants();
      const a1Id = t.orgA.projects[0].id;
      const b1Id = t.orgB.projects[0].id;
      const b1Key = t.orgB.projects[0].apiKey.key;
      const start = new Date(Date.now() - 10 * 60 * 1000);

      await createTestTrace({ projectId: a1Id, startTime: start });
      await createTestTrace({ projectId: a1Id, startTime: start });
      await createTestTrace({ projectId: b1Id, startTime: start });

      const res = await request(app.server)
        .get('/api/v1/traces/volume')
        .query(window())
        .set('x-api-key', b1Key)
        .expect(200);

      expect(res.body.reduce((s: number, b: any) => s + b.total, 0)).toBe(1);
    });

    it('org B api key cannot pass the id of an org A project', async () => {
      const t = await createIsolatedTenants();
      const a1Id = t.orgA.projects[0].id;
      const b1Key = t.orgB.projects[0].apiKey.key;

      await request(app.server)
        .get('/api/v1/traces/volume')
        .query({ ...window(), projectId: a1Id })
        .set('x-api-key', b1Key)
        .expect(403);
    });
  });
});

// ----------------------------------------------------------------------------
// Span analytics routes
// ----------------------------------------------------------------------------
describe('Tenant isolation - span analytics API', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await build();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAllTables();
  });

  const window = () => ({
    from: new Date(Date.now() - 3600_000).toISOString(),
    to: new Date(Date.now() + 3600_000).toISOString(),
  });

  /** One marker span in B1 and a plain span in A1, the key of A1 asks. */
  async function seed() {
    const t = await createIsolatedTenants();
    const a1Id = t.orgA.projects[0].id;
    const b1Id = t.orgB.projects[0].id;
    await createTestSpan({
      projectId: a1Id,
      serviceName: 'svc-a1',
      operationName: 'op-a1',
      attributes: { 'a1.key': 'v', 'gen_ai.conversation.id': 'conv-a1', 'gen_ai.operation.name': 'chat' },
    });
    await createTestSpan({
      projectId: b1Id,
      serviceName: 'marker-b1',
      operationName: 'marker-op',
      durationMs: 777,
      attributes: { 'marker.key': 'marker-value', 'gen_ai.conversation.id': 'marker-conv', 'gen_ai.operation.name': 'chat' },
      resourceAttributes: { 'marker.resource': 'x' },
    });
    return { t, a1Id, b1Id, a1Key: t.orgA.projects[0].apiKey.key, b1Key: t.orgB.projects[0].apiKey.key };
  }

  const routes: Array<[string, Record<string, unknown>]> = [
    ['', {}],
    ['/aggregate', { groupBy: ['service', 'operation'] }],
    ['/heatmap', {}],
    ['/attribute-keys', {}],
    ['/rank', { service: 'marker-b1', operation: 'marker-op', durationMs: 100 }],
    ['/conversations', {}],
    ['/conversations/turns', { id: 'marker-conv' }],
  ];

  it('the key of A1 gets 403 for B1, and the body never carries the marker', async () => {
    const { b1Id, a1Key } = await seed();
    for (const [path, extra] of routes) {
      const res = await request(app.server)
        .get(`/api/v1/spans${path}`)
        .query({ projectId: b1Id, ...window(), ...extra })
        .set('x-api-key', a1Key);
      expect(res.status, path).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain('marker');
    }
  });

  it('without a projectId the key of A1 sees only A1', async () => {
    const { a1Key } = await seed();
    for (const [path, extra] of routes) {
      const res = await request(app.server)
        .get(`/api/v1/spans${path}`)
        .query({ ...window(), ...extra })
        .set('x-api-key', a1Key);
      expect(res.status, path).toBe(200);
      // The turns of a conversation echo the id asked for, which is the marker.
      const answer = path.endsWith('/turns') ? { ...res.body, id: undefined } : res.body;
      expect(JSON.stringify(answer), path).not.toContain('marker');
      if (path.endsWith('/turns')) expect(res.body.total).toBe(0);
    }
    const agg = await request(app.server)
      .get('/api/v1/spans/aggregate')
      .query({ ...window(), groupBy: 'service' })
      .set('x-api-key', a1Key)
      .expect(200);
    expect(agg.body.groups.map((g: any) => g.values[0])).toEqual(['svc-a1']);
  });

  it('a list of projects with a foreign one is refused', async () => {
    const { a1Id, b1Id, a1Key } = await seed();
    for (const [path, extra] of routes) {
      const res = await request(app.server)
        .get(`/api/v1/spans${path}`)
        .query({ projectId: `${a1Id},${b1Id}`, ...window(), ...extra })
        .set('x-api-key', a1Key);
      expect([400, 403], path).toContain(res.status);
      expect(JSON.stringify(res.body)).not.toContain('marker');
    }
  });

  it('the key of B1 sees its marker on every route', async () => {
    const { b1Id, b1Key } = await seed();
    const body = async (path: string, extra: Record<string, unknown>) =>
      (await request(app.server).get(`/api/v1/spans${path}`).query({ projectId: b1Id, ...window(), ...extra }).set('x-api-key', b1Key).expect(200)).body;

    expect((await body('', {})).spans[0].service_name).toBe('marker-b1');
    expect((await body('/aggregate', { groupBy: 'service' })).groups[0].values).toEqual(['marker-b1']);
    expect((await body('/heatmap', {})).cells).toHaveLength(1);
    expect((await body('/attribute-keys', {})).keys.map((k: any) => k.key)).toContain('marker.key');
    expect((await body('/rank', { service: 'marker-b1', operation: 'marker-op', durationMs: 100 })).total).toBe(1);
    expect((await body('/conversations', {})).conversations.map((c: any) => c.id)).toEqual(['marker-conv']);
    expect((await body('/conversations/turns', { id: 'marker-conv' })).total).toBe(1);
  });

  it('one conversation id in two organizations is two conversations', async () => {
    const t = await createIsolatedTenants();
    const a1Id = t.orgA.projects[0].id;
    const b1Id = t.orgB.projects[0].id;
    const attributes = { 'gen_ai.conversation.id': 'same-id', 'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': 3 };
    await createTestSpan({ projectId: a1Id, traceId: 'trace-of-a1', attributes });
    await createTestSpan({ projectId: b1Id, traceId: 'trace-of-b1', attributes: { ...attributes, 'gen_ai.usage.input_tokens': 40 } });
    const read = async (projectId: string, apiKey: string) => {
      const turns = await request(app.server).get('/api/v1/spans/conversations/turns').query({ projectId, id: 'same-id', ...window() }).set('x-api-key', apiKey).expect(200);
      const list = await request(app.server).get('/api/v1/spans/conversations').query({ projectId, ...window() }).set('x-api-key', apiKey).expect(200);
      return { turns: turns.body, list: list.body };
    };
    const a = await read(a1Id, t.orgA.projects[0].apiKey.key);
    expect(a.turns.traceIds).toEqual(['trace-of-a1']);
    expect(a.list.conversations.map((c: any) => [c.id, c.inputTokens])).toEqual([['same-id', 3]]);
    const b = await read(b1Id, t.orgB.projects[0].apiKey.key);
    expect(b.turns.traceIds).toEqual(['trace-of-b1']);
    expect(b.list.conversations.map((c: any) => [c.id, c.inputTokens])).toEqual([['same-id', 40]]);
  });
});
