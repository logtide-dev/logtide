import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import { build } from '../../../server.js';
import { createTestContext, createTestSpan, createTestTrace } from '../../helpers/index.js';

describe('trace totals under the list filters', () => {
  let app: any;
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  const now = Date.now();
  const win = { from: new Date(now - 3_600_000).toISOString(), to: new Date(now + 3_600_000).toISOString() };

  const get = (path: string, query: Record<string, unknown> = {}) =>
    request(app.server).get(path).query({ projectId: ctx.project.id, ...win, ...query } as any).set('x-api-key', ctx.apiKey.plainKey);

  beforeAll(async () => {
    app = await build();
    await app.ready();
  });
  beforeEach(async () => {
    ctx = await createTestContext();
    const of = { projectId: ctx.project.id, organizationId: ctx.organization.id };
    // 20 traces of web, 10 ms to 200 ms; only the last three pass through the db service.
    for (let i = 1; i <= 20; i++) {
      const traceId = `t${String(i).padStart(2, '0')}`;
      await createTestTrace({ ...of, traceId, serviceName: 'web', rootServiceName: 'web', startTime: new Date(now), durationMs: i * 10, spanCount: 2 });
      await createTestSpan({ ...of, traceId, spanId: `${traceId}-a`, serviceName: 'web', startTime: new Date(now) });
      await createTestSpan({ ...of, traceId, spanId: `${traceId}-b`, serviceName: i > 17 ? 'db' : 'cache', startTime: new Date(now) });
    }
  });
  afterAll(async () => {
    await app.close();
  });

  it('gives spans and the p95 of trace durations for the filtered traces', async () => {
    const all = (await get('/api/v1/traces/stats/filtered').expect(200)).body;
    expect(all).toMatchObject({ total_traces: 20, total_spans: 40, p95_duration_ms: 190, max_duration_ms: 200 });
    const slow = (await get('/api/v1/traces/stats/filtered', { minDurationMs: 110 }).expect(200)).body;
    expect(slow).toMatchObject({ total_traces: 10, total_spans: 20, p95_duration_ms: 200 });
    const db = (await get('/api/v1/traces/stats/filtered', { touches: 'db' }).expect(200)).body;
    expect(db).toMatchObject({ total_traces: 3, total_spans: 6, p95_duration_ms: 200 });
    const none = (await get('/api/v1/traces/stats/filtered', { touches: 'nobody' }).expect(200)).body;
    expect(none).toMatchObject({ total_traces: 0, total_spans: 0, p95_duration_ms: null });
  });

  it('filters the list, the facets and the volume by a service the trace passes through', async () => {
    const list = (await get('/api/v1/traces', { touches: 'db' }).expect(200)).body;
    expect(list.total).toBe(3);
    const facets = (await get('/api/v1/traces/facets', { touches: 'db' }).expect(200)).body;
    expect(facets.status).toEqual({ error: 0, ok: 3 });
    const volume = (await get('/api/v1/traces/volume', { touches: 'db' }).expect(200)).body;
    expect(JSON.stringify(volume)).toContain('3');
  });

  it('refuses another project', async () => {
    const other = await createTestContext();
    await get('/api/v1/traces/stats/filtered', { projectId: other.project.id }).expect(403);
  });
});
