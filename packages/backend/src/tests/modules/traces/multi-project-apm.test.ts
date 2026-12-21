import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import {
  createTestContext,
  createTestLog,
  createTestOrganization,
  createTestProject,
  createTestSpan,
  createTestTrace,
} from '../../helpers/index.js';
import { resolveProjectsAccess } from '../../../modules/auth/verify-project-access.js';
import { reservoir } from '../../../database/reservoir.js';

const DAY = 24 * 3600_000;
const UNKNOWN = '00000000-0000-4000-8000-00000000dead';
const DENIED = 'Access denied - you do not have access to this project';

async function createSession(userId: string) {
  const token = crypto.randomBytes(32).toString('hex');
  await db.insertInto('sessions').values({ user_id: userId, token, expires_at: new Date(Date.now() + DAY) }).execute();
  return token;
}

/**
 * The fixture of every case: the user owns an organization with projects p1
 * and p2 and a soft-deleted project, and is a plain member of a second
 * organization (project q). A third organization (project foreign) is not
 * theirs.
 */
async function setup() {
  const ctx = await createTestContext();
  const p2 = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
  const deleted = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
  await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', deleted.id).execute();
  const other = await createTestOrganization();
  await db.insertInto('organization_members').values({ user_id: ctx.user.id, organization_id: other.id, role: 'member' }).execute();
  const q = await createTestProject({ organizationId: other.id });
  const foreignOrg = await createTestOrganization();
  const foreign = await createTestProject({ organizationId: foreignOrg.id });
  return { ctx, p1: ctx.project, p2, deleted, q, foreign };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

/**
 * p1: api "GET /a" (10 ms), with a db call; web "checkout", which calls pay
 * "charge" in p2. p2: api "GET /a" (30 ms, error), pay "charge". q and the
 * deleted project: api "GET /a" (5000 ms), which no allowed answer may count.
 */
async function seed(f: Fixture) {
  const start = new Date(Date.now() - 60_000);
  const at = (ms: number) => new Date(start.getTime() + ms);
  const traceA1 = crypto.randomBytes(16).toString('hex');
  const traceA2 = crypto.randomBytes(16).toString('hex');
  const traceX = crypto.randomBytes(16).toString('hex');

  await createTestTrace({ projectId: f.p1.id, traceId: traceA1, serviceName: 'api', rootServiceName: 'api', rootOperationName: 'GET /a', startTime: start, durationMs: 10 });
  await createTestTrace({ projectId: f.p2.id, traceId: traceA2, serviceName: 'api', rootServiceName: 'api', rootOperationName: 'GET /a', startTime: start, durationMs: 30, error: true });
  await createTestTrace({ projectId: f.p1.id, traceId: traceX, serviceName: 'web', rootServiceName: 'web', rootOperationName: 'checkout', startTime: start, durationMs: 50 });
  await createTestTrace({ projectId: f.p2.id, traceId: traceX, serviceName: 'pay', startTime: at(5), durationMs: 25 });

  const a1 = await createTestSpan({ projectId: f.p1.id, traceId: traceA1, spanId: 'mp-a1', serviceName: 'api', operationName: 'GET /a', kind: 'SERVER', startTime: start, durationMs: 10 });
  await createTestSpan({ projectId: f.p1.id, traceId: traceA1, spanId: 'mp-db', parentSpanId: a1.span_id, serviceName: 'db', operationName: 'SELECT', kind: 'CLIENT', startTime: at(1), durationMs: 5 });
  await createTestSpan({ projectId: f.p2.id, traceId: traceA2, spanId: 'mp-a2', serviceName: 'api', operationName: 'GET /a', kind: 'SERVER', statusCode: 'ERROR', startTime: start, durationMs: 30 });
  const web = await createTestSpan({ projectId: f.p1.id, traceId: traceX, spanId: 'mp-web', serviceName: 'web', operationName: 'checkout', kind: 'SERVER', startTime: start, durationMs: 50 });
  await createTestSpan({ projectId: f.p2.id, traceId: traceX, spanId: 'mp-pay', parentSpanId: web.span_id, serviceName: 'pay', operationName: 'charge', kind: 'SERVER', startTime: at(5), durationMs: 25 });

  for (const projectId of [f.q.id, f.deleted.id, f.foreign.id]) {
    await createTestTrace({ projectId, serviceName: 'secret', startTime: start, durationMs: 5000 });
    await createTestSpan({ projectId, serviceName: 'api', operationName: 'GET /a', kind: 'SERVER', startTime: start, durationMs: 5000 });
  }
}

const window = () => ({ from: new Date(Date.now() - 3600_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() });

/** Every route of this workstream that takes the project list, with the extra params it needs. */
const ROUTES: Array<{ path: string; extra?: Record<string, unknown> }> = [
  { path: '/api/v1/traces/operations' },
  { path: '/api/v1/traces/latency-histogram' },
  { path: '/api/v1/traces/stats' },
  { path: '/api/v1/traces/services' },
  { path: '/api/v1/traces/dependencies' },
  { path: '/api/v1/traces/service-map' },
  { path: '/api/v1/spans' },
  { path: '/api/v1/spans/aggregate', extra: { groupBy: 'service' } },
  { path: '/api/v1/spans/heatmap' },
  { path: '/api/v1/spans/attribute-keys' },
  { path: '/api/v1/spans/rank', extra: { service: 'api', operation: 'GET /a', durationMs: 20 } },
];

describe('resolveProjectsAccess', () => {
  let f: Fixture;

  beforeEach(async () => {
    f = await setup();
  });

  it('returns the ids when every one is a live project of one organization of the user', async () => {
    expect(await resolveProjectsAccess([f.p1.id, f.p2.id], f.ctx.user.id)).toEqual([f.p1.id, f.p2.id]);
    expect(await resolveProjectsAccess([f.q.id], f.ctx.user.id)).toEqual([f.q.id]);
  });

  it('drops repeats and reads an uppercase id as its project', async () => {
    expect(await resolveProjectsAccess([f.p1.id, f.p1.id.toUpperCase()], f.ctx.user.id)).toEqual([f.p1.id]);
  });

  it('refuses ids of two organizations, even both of the user', async () => {
    expect(await resolveProjectsAccess([f.p1.id, f.q.id], f.ctx.user.id)).toBeNull();
    expect(await resolveProjectsAccess([f.q.id, f.p1.id, f.p2.id], f.ctx.user.id)).toBeNull();
  });

  it('refuses a foreign, unknown or malformed id wherever it stands', async () => {
    expect(await resolveProjectsAccess([f.foreign.id, f.p1.id], f.ctx.user.id)).toBeNull();
    expect(await resolveProjectsAccess([f.p1.id, f.p2.id, f.foreign.id], f.ctx.user.id)).toBeNull();
    expect(await resolveProjectsAccess([f.p1.id, UNKNOWN], f.ctx.user.id)).toBeNull();
    expect(await resolveProjectsAccess([f.p1.id, 'not-a-uuid'], f.ctx.user.id)).toBeNull();
    expect(await resolveProjectsAccess([], f.ctx.user.id)).toBeNull();
  });

  it('leaves soft-deleted projects out, and refuses when nothing is left', async () => {
    expect(await resolveProjectsAccess([f.p1.id, f.deleted.id], f.ctx.user.id)).toEqual([f.p1.id]);
    expect(await resolveProjectsAccess([f.deleted.id], f.ctx.user.id)).toBeNull();
  });

  it('reads the projects once', async () => {
    const spy = vi.spyOn(db, 'selectFrom');
    try {
      await resolveProjectsAccess([f.p1.id, f.p2.id, f.foreign.id], f.ctx.user.id);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('several projects in the APM and span analytics routes', () => {
  let app: any;
  let f: Fixture;
  let token: string;

  beforeEach(async () => {
    if (!app) {
      app = await build();
      await app.ready();
    }
    f = await setup();
    await seed(f);
    token = await createSession(f.ctx.user.id);
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  const get = (path: string, query: Record<string, unknown>) =>
    request(app.server).get(path).query(query as any).set('Authorization', `Bearer ${token}`);
  const both = () => `${f.p1.id},${f.p2.id}`;

  it('operations: one row per service and operation over the projects, counts added up', async () => {
    const res = await get('/api/v1/traces/operations', { projectId: both() }).expect(200);
    const rows = Object.fromEntries(res.body.operations.map((o: any) => [`${o.service}/${o.operation}`, o]));
    expect(Object.keys(rows).sort()).toEqual(['api/GET /a', 'pay/charge', 'web/checkout']);
    expect([rows['api/GET /a'].count, rows['api/GET /a'].errorCount]).toEqual([2, 1]);
    expect(rows['api/GET /a'].avgMs).toBeCloseTo(20, 5);
  });

  it('operations of one project are unchanged, as a single id and as the projects list of one', async () => {
    const one = await get('/api/v1/traces/operations', { projectId: f.p1.id }).expect(200);
    expect(one.body.operations.map((o: any) => [`${o.service}/${o.operation}`, o.count]).sort()).toEqual([['api/GET /a', 1], ['web/checkout', 1]]);
    const strip = (body: any) => body.operations.map(({ throughputPerMin: _t, ...rest }: any) => rest);
    const again = await get('/api/v1/traces/operations', { projectId: `${f.p1.id},${f.p1.id}` }).expect(200);
    expect(strip(again.body)).toEqual(strip(one.body));
  });

  it('a soft-deleted project in the list is left out; alone it is refused', async () => {
    const one = await get('/api/v1/traces/operations', { projectId: f.p1.id }).expect(200);
    const withDeleted = await get('/api/v1/traces/operations', { projectId: `${f.p1.id},${f.deleted.id}` }).expect(200);
    expect(withDeleted.body.operations.map((o: any) => [o.service, o.operation, o.count])).toEqual(
      one.body.operations.map((o: any) => [o.service, o.operation, o.count])
    );
    const alone = await get('/api/v1/traces/operations', { projectId: f.deleted.id }).expect(403);
    expect(alone.body.error).toBe(DENIED);
  });

  it('latency histogram and stats count the spans and traces of both projects', async () => {
    const window = { from: new Date(Date.now() - DAY).toISOString(), to: new Date(Date.now() + 60_000).toISOString() };
    const hist = (projectId: string) => get('/api/v1/traces/latency-histogram', { projectId, operation: 'GET /a', ...window }).expect(200);
    const [h, h1, h2] = await Promise.all([hist(both()), hist(f.p1.id), hist(f.p2.id)]);
    expect(h.body.bounds).toEqual(h1.body.bounds);
    expect(h.body.counts).toEqual(h1.body.counts.map((n: number, i: number) => n + h2.body.counts[i]));
    expect(h.body.counts.reduce((s: number, n: number) => s + n, 0)).toBe(2);

    const stats = (projectId: string) => get('/api/v1/traces/stats', { projectId, ...window }).expect(200);
    const [s, s1, s2] = await Promise.all([stats(both()), stats(f.p1.id), stats(f.p2.id)]);
    expect(Object.keys(s.body).sort()).toEqual(Object.keys(s1.body).sort());
    expect(s.body.total_traces).toBe(s1.body.total_traces + s2.body.total_traces);
    expect(s.body.error_count).toBe(1);
    expect(s.body.p95_duration_ms).toBeGreaterThan(0);
    expect(s.body.p95_duration_ms).toBeLessThan(5000);
  });

  it('services: every name of the projects once', async () => {
    const res = await get('/api/v1/traces/services', { projectId: both() }).expect(200);
    expect(res.body.services).toEqual(['api', 'pay', 'web']);
    const one = await get('/api/v1/traces/services', { projectId: f.p1.id }).expect(200);
    expect(one.body.services).toEqual(['api', 'web']);
  });

  it('dependencies and service map: calls across the projects of the list, one node per service name', async () => {
    const edges = (body: any) => body.edges.map((e: any) => `${e.source}->${e.target}`).sort();
    const deps = await get('/api/v1/traces/dependencies', { projectId: both(), ...window() }).expect(200);
    expect(edges(deps.body)).toEqual(['api->db', 'web->pay']);
    const depsOne = await get('/api/v1/traces/dependencies', { projectId: f.p1.id, ...window() }).expect(200);
    expect(edges(depsOne.body)).toEqual(['api->db']);

    const map = await get('/api/v1/traces/service-map', { projectId: both(), ...window() }).expect(200);
    expect(edges(map.body)).toEqual(['api->db', 'web->pay']);
    const names = map.body.nodes.map((n: any) => n.name).sort();
    expect(names).toEqual(['api', 'db', 'pay', 'web']);
    const api = map.body.nodes.find((n: any) => n.name === 'api');
    expect(api.totalCalls).toBe(2);
    expect(api.errorRate).toBeCloseTo(0.5, 5);
    // The shape of a node and an edge is the one of a single project.
    const mapOne = await get('/api/v1/traces/service-map', { projectId: f.p1.id, ...window() }).expect(200);
    expect(Object.keys(map.body.nodes[0]).sort()).toEqual(Object.keys(mapOne.body.nodes[0]).sort());
    expect(edges(mapOne.body)).toEqual(['api->db']);
  });

  it('service map log co-occurrence pairs logs of one trace across the projects of the list only', async () => {
    // Log co-occurrence is read on TimescaleDB only.
    if (reservoir.getEngineType() !== 'timescale') return;
    for (let i = 0; i < 2; i++) {
      const traceId = crypto.randomBytes(16).toString('hex');
      const time = new Date(Date.now() - 30_000);
      await createTestLog({ projectId: f.p1.id, service: 'log-a', trace_id: traceId, time });
      await createTestLog({ projectId: f.p2.id, service: 'log-b', trace_id: traceId, time });
      // Same trace id in a project outside the list: never paired.
      await createTestLog({ projectId: f.q.id, service: 'log-q', trace_id: traceId, time });
    }
    const logEdges = (body: any) =>
      body.edges.filter((e: any) => e.type === 'log_correlation').map((e: any) => `${e.source}->${e.target}:${e.callCount}`);
    const map = await get('/api/v1/traces/service-map', { projectId: both(), ...window() }).expect(200);
    expect(logEdges(map.body)).toEqual(['log-a->log-b:2']);
    const one = await get('/api/v1/traces/service-map', { projectId: f.p1.id, ...window() }).expect(200);
    expect(logEdges(one.body)).toEqual([]);
  });

  it('span analytics take the list: the list carries each span project', async () => {
    const res = await get('/api/v1/spans', { projectId: both(), ...window(), service: 'api' }).expect(200);
    expect(res.body.spans.map((s: any) => s.project_id).sort()).toEqual([f.p1.id, f.p2.id].sort());
    const agg = await get('/api/v1/spans/aggregate', { projectId: both(), ...window(), groupBy: 'service', service: 'api' }).expect(200);
    expect(agg.body.groups.map((g: any) => [g.values, g.count])).toEqual([[['api'], 2]]);
    const rank = await get('/api/v1/spans/rank', { projectId: both(), ...window(), service: 'api', operation: 'GET /a', durationMs: 20 }).expect(200);
    expect(rank.body).toEqual({ below: 1, equal: 0, total: 2 });
  });

  it('every route answers 200 for the list and for one project', async () => {
    for (const { path, extra } of ROUTES) {
      for (const projectId of [both(), f.p1.id]) {
        const res = await get(path, { projectId, ...window(), ...extra });
        expect(res.status, `${path} ${projectId} ${JSON.stringify(res.body)}`).toBe(200);
      }
    }
  });

  it('every route refuses ids of two organizations, a foreign or an unknown id with 403 and nothing else', async () => {
    const lists = [
      `${f.p1.id},${f.q.id}`,
      `${f.q.id},${f.p1.id},${f.p2.id}`,
      `${f.p1.id},${f.foreign.id}`,
      `${f.foreign.id},${f.p1.id},${f.p2.id}`,
      `${f.p1.id},${UNKNOWN}`,
      `${f.p1.id},${f.p2.id},${f.q.id},${f.foreign.id}`,
    ];
    for (const { path, extra } of ROUTES) {
      for (const projectId of lists) {
        const res = await get(path, { projectId, ...window(), ...extra });
        expect(res.status, `${path} ${projectId}`).toBe(403);
        expect(res.body).toEqual({ error: DENIED });
      }
    }
  });

  it('conversations still take one project', async () => {
    const res = await get('/api/v1/spans/conversations', { projectId: both(), ...window() }).expect(400);
    expect(res.body.error).toBe('Span queries take one project');
  });

  it('an API key reads its own project only', async () => {
    const key = f.ctx.apiKey.plainKey;
    for (const { path, extra } of ROUTES) {
      const own = await request(app.server).get(path).query({ ...window(), ...extra } as any).set('x-api-key', key);
      expect(own.status, `${path} without projectId`).toBe(200);
      const named = await request(app.server).get(path).query({ projectId: f.p1.id, ...window(), ...extra } as any).set('x-api-key', key);
      expect(named.status, `${path} own projectId`).toBe(200);
      for (const projectId of [both(), f.p2.id, `${f.p1.id},${f.p1.id}`]) {
        const res = await request(app.server).get(path).query({ projectId, ...window(), ...extra } as any).set('x-api-key', key);
        expect(res.status, `${path} ${projectId}`).toBe(403);
      }
    }
    const ops = await request(app.server).get('/api/v1/traces/operations').set('x-api-key', key).expect(200);
    expect(ops.body.operations.find((o: any) => o.service === 'api').count).toBe(1);
  });
});
