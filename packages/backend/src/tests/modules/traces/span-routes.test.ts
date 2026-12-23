import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { sql } from 'kysely';
import { QueryTimeoutError } from '@logtide/reservoir';
import { zonedDayKey } from '@logtide/shared';
import { build } from '../../../server.js';
import { createTestContext, createTestSpan } from '../../helpers/index.js';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const TIMEOUT_MESSAGE = 'This query took too long. Narrow the time range or remove the group-by.';

async function createSession(userId: string) {
  const token = crypto.randomBytes(32).toString('hex');
  await db
    .insertInto('sessions')
    .values({ user_id: userId, token, expires_at: new Date(Date.now() + DAY) })
    .execute();
  return token;
}

describe('Span routes', () => {
  let app: any;
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  let key: string;
  let now: number;

  const win = (extra: Record<string, unknown> = {}, fromMs = HOUR, toMs = HOUR) => ({
    projectId: ctx.project.id,
    from: new Date(now - fromMs).toISOString(),
    to: new Date(now + toMs).toISOString(),
    ...extra,
  });
  const get = (path: string, query: Record<string, unknown>) =>
    request(app.server).get(`/api/v1/spans${path}`).query(query as any).set('x-api-key', key);
  const span = (o: Parameters<typeof createTestSpan>[0] = {}) =>
    createTestSpan({ projectId: ctx.project.id, organizationId: ctx.organization.id, startTime: new Date(now), ...o });

  beforeEach(async () => {
    if (!app) {
      app = await build();
      await app.ready();
    }
    ctx = await createTestContext();
    key = ctx.apiKey.plainKey;
    now = Date.now();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  describe('GET /api/v1/spans', () => {
    it('is 401 without auth', async () => {
      await request(app.server).get('/api/v1/spans').query(win()).expect(401);
    });

    it('answers 504 when the database stops the query at the time limit', async () => {
      const options = (reservoir as any).engine.options as { analyticsTimeoutMs?: number };
      const before = options.analyticsTimeoutMs;
      options.analyticsTimeoutMs = 200;
      try {
        // A locked table: the query waits until the limit ends it.
        await db.transaction().execute(async (trx) => {
          await sql`LOCK TABLE spans IN ACCESS EXCLUSIVE MODE`.execute(trx);
          for (const path of ['', '/aggregate']) {
            expect((await get(path, win()).expect(504)).body).toEqual({ error: TIMEOUT_MESSAGE });
          }
        });
      } finally {
        options.analyticsTimeoutMs = before;
      }
      await get('', win()).expect(200);
    });

    it('the list and the aggregate agree on every status; a span without one is UNSET', async () => {
      await span({ serviceName: 'ok', statusCode: 'OK' });
      await span({ serviceName: 'error', statusCode: 'ERROR' });
      await span({ serviceName: 'unset', statusCode: 'UNSET' });
      await span({ serviceName: 'none' });
      const groups = (await get('/aggregate', win({ groupBy: 'status' })).expect(200)).body.groups;
      expect(groups.map((g: any) => [g.values[0], g.count])).toEqual([['UNSET', 2], ['ERROR', 1], ['OK', 1]]);
      for (const [status, names] of [
        ['OK', ['ok']], ['ERROR', ['error']], ['UNSET', ['none', 'unset']], [['OK', 'UNSET'], ['none', 'ok', 'unset']],
        [['OK', 'ERROR', 'UNSET'], ['error', 'none', 'ok', 'unset']],
      ] as const) {
        const list = (await get('', win({ status })).expect(200)).body;
        expect(list.spans.map((s: any) => s.service_name).sort()).toEqual(names);
        expect(list.total).toBe(names.length);
        expect((await get('/aggregate', win({ status })).expect(200)).body.groups[0].count).toBe(names.length);
      }
    });

    it('filters by service, operation, kind, status and durations', async () => {
      await span({ serviceName: 'a', operationName: 'op1', kind: 'SERVER', statusCode: 'OK', durationMs: 10 });
      await span({ serviceName: 'b', operationName: 'op2', kind: 'CLIENT', statusCode: 'ERROR', durationMs: 500 });
      await span({ serviceName: 'c', operationName: 'op3', kind: 'INTERNAL', statusCode: 'UNSET', durationMs: 100 });

      const names = async (q: Record<string, unknown>) =>
        (await get('', win(q)).expect(200)).body.spans.map((s: any) => s.service_name).sort();

      expect(await names({ service: 'a' })).toEqual(['a']);
      expect(await names({ service: ['a', 'b'] })).toEqual(['a', 'b']);
      expect(await names({ operation: 'op2' })).toEqual(['b']);
      expect(await names({ kind: ['SERVER', 'CLIENT'] })).toEqual(['a', 'b']);
      expect(await names({ status: ['ERROR', 'UNSET'] })).toEqual(['b', 'c']);
      expect(await names({ status: 'OK' })).toEqual(['a']);
      expect(await names({ minDurationMs: 50 })).toEqual(['b', 'c']);
      expect(await names({ maxDurationMs: 100 })).toEqual(['a', 'c']);
    });

    it('filters by attr', async () => {
      await span({ serviceName: 'a', attributes: { 'http.route': '/x' } });
      await span({ serviceName: 'b', attributes: { 'http.route': '/y' } });
      const res = await get('', win({ attr: 'http.route:/x' })).expect(200);
      expect(res.body.spans.map((s: any) => s.service_name)).toEqual(['a']);
      expect(res.body.total).toBe(1);
    });

    it('does not split service on commas', async () => {
      await span({ serviceName: 'a,b' });
      await span({ serviceName: 'a' });
      const res = await get('', win({ service: 'a,b' })).expect(200);
      expect(res.body.spans.map((s: any) => s.service_name)).toEqual(['a,b']);
    });

    it('rejects out of range paging', async () => {
      await get('', win({ limit: 201 })).expect(400);
      await get('', win({ limit: 0 })).expect(400);
      await get('', win({ offset: 10001 })).expect(400);
      await get('', win({ limit: 200, offset: 10000 })).expect(200);
    });

    it('passes the duration comparisons to the reservoir and refuses spans', async () => {
      const spy = vi.spyOn(reservoir, 'querySpans').mockResolvedValueOnce({ spans: [], total: 0 } as never);
      await get('', win({ attr: 'duration:>200ms duration:<2 k:>1', minDurationMs: 5 })).expect(200);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          minDurationMs: 5,
          durationComparisons: [
            { op: 'gt', value: 200 },
            { op: 'lt', value: 2 },
          ],
          attributeFilters: [expect.objectContaining({ key: 'k', op: 'gt', value: '1' })],
        })
      );
      const res = await get('', win({ attr: 'spans:>3' })).expect(400);
      expect(res.body.position).toBe(0);
      expect(res.body.error).toContain('spans');
    });

    it('rejects free text in attr with a position', async () => {
      const res = await get('', win({ attr: 'free text' })).expect(400);
      expect(typeof res.body.position).toBe('number');
      expect(res.body.error).toBeTruthy();
    });

    it('rejects a missing from, reversed and over long ranges', async () => {
      await get('', { projectId: ctx.project.id, to: new Date(now).toISOString() }).expect(400);
      await get('', win({}, 0, 0)).expect(200);
      await get('', {
        projectId: ctx.project.id,
        from: new Date(now + HOUR).toISOString(),
        to: new Date(now).toISOString(),
      }).expect(400);
      await get('', win({}, 32 * DAY, 0)).expect(400);
      await get('', win({}, 31 * DAY, 0)).expect(200);
    });

    it('returns no events or links but keeps attributes', async () => {
      await span({
        attributes: { k: 'v' },
        events: [{ name: 'e' }],
        links: [{ trace_id: 'x' }],
      });
      const res = await get('', win()).expect(200);
      const s = res.body.spans[0];
      expect(s).not.toHaveProperty('events');
      expect(s).not.toHaveProperty('links');
      expect(s.attributes).toEqual({ k: 'v' });
      expect(s.span_id).toBeTruthy();
      expect(s.service_name).toBeTruthy();
    });

    it('sorts by duration', async () => {
      await span({ durationMs: 30, operationName: 'mid' });
      await span({ durationMs: 900, operationName: 'slow' });
      await span({ durationMs: 5, operationName: 'fast' });
      const res = await get('', win({ sortBy: 'duration', sortOrder: 'desc' })).expect(200);
      expect(res.body.spans.map((s: any) => s.operation_name)).toEqual(['slow', 'mid', 'fast']);
    });
  });

  describe('GET /api/v1/spans/aggregate', () => {
    it('groups by two dimensions and adds errorRate', async () => {
      await span({ serviceName: 'a', kind: 'SERVER', statusCode: 'ERROR', durationMs: 10 });
      await span({ serviceName: 'a', kind: 'SERVER', statusCode: 'OK', durationMs: 30 });
      await span({ serviceName: 'b', kind: 'CLIENT', statusCode: 'OK', durationMs: 20 });
      const res = await get('/aggregate', win({ groupBy: ['service', 'kind'] })).expect(200);
      expect(res.body.groups).toHaveLength(2);
      const top = res.body.groups[0];
      expect(top.values).toEqual(['a', 'SERVER']);
      expect(top.count).toBe(2);
      expect(top.errorCount).toBe(1);
      expect(top.errorRate).toBe(0.5);
      expect(top.sumMs).toBe(40);
      expect(res.body.totalGroups).toBe(2);
      expect(['exact', 'approximate']).toContain(res.body.percentiles);
      expect(res.body.bucketSeconds).toBeNull();
      expect(top).not.toHaveProperty('series');
    });

    it('validates groupBy, orderBy and limit', async () => {
      await get('/aggregate', win({ groupBy: ['service', 'kind', 'status'] })).expect(400);
      await get('/aggregate', win({ groupBy: 'bogus' })).expect(400);
      await get('/aggregate', win({ groupBy: 'attr:' })).expect(400);
      await get('/aggregate', win({ groupBy: `attr:${'k'.repeat(201)}` })).expect(400);
      await get('/aggregate', win({ orderBy: 'bogus' })).expect(400);
      await get('/aggregate', win({ limit: 101 })).expect(400);
      await get('/aggregate', win({ limit: 100, orderBy: 'p95Ms' })).expect(200);
    });

    it('caps a range with an attribute group-by at 7 days', async () => {
      const res = await get('/aggregate', win({ groupBy: 'attr:http.route' }, 8 * DAY, 0)).expect(400);
      expect(res.body.error).toContain('7 days');
      await get('/aggregate', win({ groupBy: 'attr:http.route' }, 7 * DAY, 0)).expect(200);
      await get('/aggregate', win({ groupBy: 'service' }, 8 * DAY, 0)).expect(200);
    });

    it('returns series and the shared bucket size', async () => {
      await span({ serviceName: 'a', statusCode: 'ERROR' });
      await span({ serviceName: 'a', statusCode: 'OK' });
      const res = await get('/aggregate', win({ groupBy: 'service', series: true }, 12 * HOUR, 12 * HOUR)).expect(200);
      expect(res.body.bucketSeconds).toBe(3600);
      const g = res.body.groups[0];
      expect(g.series.length).toBeGreaterThan(0);
      const p = g.series[0];
      expect(new Date(p.time).toISOString()).toBe(p.time);
      expect(p.errorRate).toBe(p.errorCount / p.count);
      expect(p).toHaveProperty('p99Ms');
    });

    it('puts the null group first when it is the largest', async () => {
      for (let i = 0; i < 99; i++) await span({ operationName: `n${i}` });
      await span({ attributes: { 'http.route': '/only' } });
      const res = await get('/aggregate', win({ groupBy: 'attr:http.route' })).expect(200);
      expect(res.body.groups[0].values).toEqual([null]);
      expect(res.body.groups[0].count).toBe(99);
      expect(res.body.groups[1].values).toEqual(['/only']);
    });

    it('maps a timeout to 504 with the fixed message', async () => {
      vi.spyOn(reservoir, 'aggregateSpans').mockRejectedValueOnce(new QueryTimeoutError(30_000));
      const res = await get('/aggregate', win({ groupBy: 'service' })).expect(504);
      expect(res.body).toEqual({ error: TIMEOUT_MESSAGE });
    });
  });

  describe('GET /api/v1/spans/heatmap', () => {
    it('returns cells, bounds and the shared bucket size', async () => {
      await span({ durationMs: 10 });
      await span({ durationMs: 10, statusCode: 'ERROR' });
      await span({ durationMs: 9000 });
      const res = await get('/heatmap', win({}, 12 * HOUR, 12 * HOUR)).expect(200);
      expect(res.body.bounds).toHaveLength(16);
      expect(res.body.bucketSeconds).toBe(3600);
      expect(res.body.cells.length).toBeGreaterThanOrEqual(2);
      const c = res.body.cells[0];
      expect(Object.keys(c).sort()).toEqual(['bucket', 'count', 'errorCount', 'time']);
      expect(new Date(c.time).toISOString()).toBe(c.time);
      expect(res.body.cells.reduce((n: number, x: any) => n + x.count, 0)).toBe(3);
    });

    it('cuts daily columns in the days of the zone asked for', async () => {
      // Half an hour before a UTC midnight: already the next day in Rome.
      const at = new Date(Math.floor(now / DAY) * DAY - 3 * DAY - 30 * 60_000);
      await span({ durationMs: 10, startTime: at });
      await span({ durationMs: 10, startTime: at });
      const range = win({ timezone: 'Europe/Rome' }, 20 * DAY, 0);
      const res = await get('/heatmap', range).expect(200);
      expect(res.body).toMatchObject({ dayZone: 'Europe/Rome', bucketSeconds: 86400 });
      expect(res.body.cells).toHaveLength(1);
      expect(res.body.cells[0].count).toBe(2);
      expect(res.body.starts).toContain(res.body.cells[0].time);
      expect(zonedDayKey(Date.parse(res.body.cells[0].time), 'Europe/Rome')).toBe(zonedDayKey(at.getTime(), 'Europe/Rome'));

      const utc = await get('/heatmap', win({}, 20 * DAY, 0)).expect(200);
      expect(utc.body.dayZone).toBe('UTC');
      expect(utc.body.starts).toBeUndefined();
      const series = await get('/aggregate', win({ series: true, timezone: 'Europe/Rome' }, 20 * DAY, 0)).expect(200);
      expect(series.body.dayZone).toBe('UTC');
    });

    it('refuses a zone it does not know', async () => {
      for (const path of ['/heatmap', '/aggregate']) {
        await get(path, win({ timezone: 'Mars/Olympus' })).expect(400);
      }
    });

    it('uses day buckets for a 31 day range', async () => {
      const res = await get('/heatmap', win({}, 31 * DAY, 0)).expect(200);
      expect(res.body.bucketSeconds).toBe(86400);
    });

    it('maps a timeout to 504', async () => {
      vi.spyOn(reservoir, 'getSpanHeatmap').mockRejectedValueOnce(new QueryTimeoutError(30_000));
      const res = await get('/heatmap', win()).expect(504);
      expect(res.body.error).toBe(TIMEOUT_MESSAGE);
    });
  });

  describe('GET /api/v1/spans/attribute-keys', () => {
    it('lists keys with source and count', async () => {
      await span({ serviceName: 'a', attributes: { 'http.route': '/x' }, resourceAttributes: { 'k8s.pod': 'p' } });
      await span({ serviceName: 'b', attributes: { other: 1 } });
      const res = await get('/attribute-keys', win()).expect(200);
      const keys = res.body.keys as Array<{ key: string; source: string; count: number }>;
      expect(keys.find((k) => k.key === 'http.route')).toEqual({ key: 'http.route', source: 'span', count: 1 });
      expect(keys.find((k) => k.key === 'k8s.pod')?.source).toBe('resource');
      const onlyA = await get('/attribute-keys', win({ service: 'a' })).expect(200);
      expect(onlyA.body.keys.map((k: any) => k.key)).not.toContain('other');
    });
  });

  describe('GET /api/v1/spans/rank', () => {
    it('counts spans below and equal', async () => {
      for (const d of [10, 20, 20, 30]) await span({ serviceName: 'a', operationName: 'op', durationMs: d });
      await span({ serviceName: 'a', operationName: 'other', durationMs: 5 });
      const res = await get('/rank', win({ service: 'a', operation: 'op', durationMs: 20 })).expect(200);
      expect(res.body).toEqual({ below: 1, equal: 2, total: 4 });
    });

    it('requires service, operation and a non-negative durationMs', async () => {
      await get('/rank', win({ service: 'a', operation: 'op' })).expect(400);
      await get('/rank', win({ service: 'a', operation: 'op', durationMs: -1 })).expect(400);
      await get('/rank', win({ operation: 'op', durationMs: 1 })).expect(400);
      await get('/rank', win({ service: 'a', durationMs: 1 })).expect(400);
      await get('/rank', win({ service: 'a', operation: 'op', durationMs: 0 })).expect(200);
    });
  });

  describe('access', () => {
    const paths = ['', '/aggregate', '/heatmap', '/attribute-keys', '/rank', '/conversations', '/conversations/turns'];
    const extra = { service: 'a', operation: 'op', durationMs: 1, id: 'c' };

    it('refuses the key of another project', async () => {
      const other = await createTestContext();
      for (const p of paths) {
        await request(app.server)
          .get(`/api/v1/spans${p}`)
          .query(win(extra) as any)
          .set('x-api-key', other.apiKey.plainKey)
          .expect(403);
      }
    });

    it('refuses a session user of another organization', async () => {
      const other = await createTestContext();
      const token = await createSession(other.user.id);
      for (const p of paths) {
        await request(app.server)
          .get(`/api/v1/spans${p}`)
          .query(win(extra) as any)
          .set('Authorization', `Bearer ${token}`)
          .expect(403);
      }
    });

    it('accepts a session user of the project and the project key', async () => {
      const token = await createSession(ctx.user.id);
      await request(app.server)
        .get('/api/v1/spans')
        .query(win() as any)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      await get('', win()).expect(200);
    });

    it('ignores an organizationId query value and never forwards it', async () => {
      const q = vi.spyOn(reservoir, 'querySpans');
      const a = vi.spyOn(reservoir, 'aggregateSpans');
      const h = vi.spyOn(reservoir, 'getSpanHeatmap');
      const k = vi.spyOn(reservoir, 'getSpanAttributeKeys');
      const r = vi.spyOn(reservoir, 'getSpanDurationRank');
      const c = vi.spyOn(reservoir, 'getSpanConversations');
      const t = vi.spyOn(reservoir, 'getSpanConversationTurns');
      const org = { organizationId: crypto.randomUUID() };
      await get('', win(org)).expect(200);
      await get('/aggregate', win(org)).expect(200);
      await get('/heatmap', win(org)).expect(200);
      await get('/attribute-keys', win(org)).expect(200);
      await get('/rank', win({ ...org, ...extra })).expect(200);
      await get('/conversations', win(org)).expect(200);
      await get('/conversations/turns', win({ ...org, id: 'c' })).expect(200);
      for (const spy of [q, a, h, k, r, c, t]) {
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0][0]).not.toHaveProperty('organizationId');
        expect(spy.mock.calls[0][0].projectId).toBe(ctx.project.id);
      }
    });
  });

  describe('GET /api/v1/traces/stats, facets and volume timeouts', () => {
    it('maps QueryTimeoutError to 504', async () => {
      vi.spyOn(reservoir, 'getTraceStats').mockRejectedValueOnce(new QueryTimeoutError(30_000));
      const stats = await request(app.server)
        .get('/api/v1/traces/stats')
        .query({ projectId: ctx.project.id })
        .set('x-api-key', key)
        .expect(504);
      expect(stats.body.error).toBe(TIMEOUT_MESSAGE);

      vi.spyOn(reservoir, 'getTraceFacets').mockRejectedValueOnce(new QueryTimeoutError(30_000));
      await request(app.server)
        .get('/api/v1/traces/facets')
        .query({ projectId: ctx.project.id })
        .set('x-api-key', key)
        .expect(504);

      vi.spyOn(reservoir, 'getTraceVolume').mockRejectedValueOnce(new QueryTimeoutError(30_000));
      await request(app.server)
        .get('/api/v1/traces/volume')
        .query(win() as any)
        .set('x-api-key', key)
        .expect(504);
    });
  });
});
