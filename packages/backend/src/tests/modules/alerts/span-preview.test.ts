import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { QueryTimeoutError } from '@logtide/reservoir';
import type { SpanAlertConfig } from '@logtide/shared';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { contextPlugin } from '../../../context/index.js';
import { alertsRoutes } from '../../../modules/alerts/index.js';
import { previewSpanAlert, countPreviewFirings } from '../../../modules/alerts/span-preview.js';
import { createTestContext } from '../../helpers/factories.js';
import { seedSpans, spanConfig, type SpanSeed } from './span-test-helpers.js';

const NOW = new Date('2026-12-16T10:07:30.000Z');
/** Minutes before 10:00, a bucket boundary of every window. */
const before10 = (minutes: number) => new Date(Date.parse('2026-12-16T10:00:00.000Z') - minutes * 60_000);

async function setup(seeds: SpanSeed[]) {
  const ctx = await createTestContext();
  const scope = { organizationId: ctx.organization.id, projectId: ctx.project.id };
  await seedSpans(scope, seeds);
  return { ...ctx, scope, preview: (config: SpanAlertConfig) => previewSpanAlert(scope.projectId, config, NOW) };
}

/** One 5 minute bucket per value, the last one ending at 10:00. */
const buckets = (values: number[], count = 10): SpanSeed[] =>
  values.map((durationMs, i) => ({ at: before10((values.length - i) * 5), count, durationMs }));

afterEach(() => vi.restoreAllMocks());

describe('span alert preview', () => {
  it('PV01 and PV02 count the runs that reach forEvaluations', async () => {
    const { preview } = await setup(buckets([800, 800, 800, 100, 800]));
    const two = await preview(spanConfig({ forEvaluations: 2 }));
    expect(two).toMatchObject({ bucketSeconds: 300, threshold: 500, wouldFire: 1, groupsCapped: false, estimated: false });
    expect(two.from).toBe('2026-12-15T10:05:00.000Z');
    expect(two.to).toBe('2026-12-16T10:05:00.000Z');
    expect(two.groups).toHaveLength(1);
    expect(two.groups[0].points).toHaveLength(288);
    expect(two.groups[0].points.filter((p) => p.value !== null).map((p) => p.value)).toEqual([800, 800, 800, 100, 800]);
    expect((await preview(spanConfig({ forEvaluations: 1 }))).wouldFire).toBe(2);
  });

  it('PV03 a 1 minute window previews 6 hours', async () => {
    const { preview } = await setup([{ at: before10(2) }]);
    const result = await preview(spanConfig({ measure: 'count', window: '1m' }));
    expect(result.bucketSeconds).toBe(60);
    expect(result.groups[0].points).toHaveLength(360);
    expect(Date.parse(result.to) - Date.parse(result.from)).toBe(6 * 3_600_000);
  });

  it('PV04 a bucket under minSpans has no value', async () => {
    const { preview } = await setup([...buckets([800, 800]), { at: before10(20), count: 4, durationMs: 900 }]);
    const points = (await preview(spanConfig())).groups[0].points.filter((p) => p.stored > 0);
    expect(points.map((p) => [p.stored, p.value])).toEqual([[4, null], [10, 800], [10, 800]]);
  });

  it('PV06 sampled spans make it an estimate', async () => {
    const { preview } = await setup([{ at: before10(5), count: 3, weight: 10 }]);
    const result = await preview(spanConfig({ measure: 'count' }));
    expect(result.estimated).toBe(true);
    expect(result.groups[0].points.find((p) => p.stored > 0)).toMatchObject({ value: 30, stored: 3 });
  });

  it('no traffic at all fires a below rule and draws a line at 0', async () => {
    const { preview } = await setup([]);
    const result = await preview(spanConfig({ measure: 'count', condition: 'below', threshold: 1 }));
    expect(result).toMatchObject({ wouldFire: 1, groups: [{ values: [] }] });
    expect(result.groups[0].points.every((p) => p.value === 0 && p.stored === 0)).toBe(true);
    expect((await preview(spanConfig())).groups).toEqual([]);
  });

  it('a group counts as stopped only after its first span, like the rule', async () => {
    const { preview } = await setup([{ service: 'web', at: before10(30), count: 20 }, { service: 'web', at: before10(0), count: 20 }]);
    const cfg = spanConfig({ measure: 'count', condition: 'below', threshold: 5, groupBy: ['service'] });
    // 09:30 and 10:00 have traffic: one gap between them, none before.
    expect((await preview(cfg)).wouldFire).toBe(1);
  });

  it('the first bucket of a group is partial and no reason to fire', async () => {
    const { preview } = await setup([
      { service: 'web', at: before10(12), count: 2 },
      ...[10, 5, 0].map((m) => ({ service: 'web', at: before10(m), count: 20 })),
    ]);
    const cfg = spanConfig({ measure: 'count', condition: 'below', threshold: 5, groupBy: ['service'] });
    expect((await preview(cfg)).wouldFire).toBe(0);
  });

  it('leaves out spans that ended after their last window was read', async () => {
    const { preview } = await setup([{ at: before10(30), count: 12, durationMs: 150_000 }]);
    const cfg = spanConfig({ threshold: 100_000, window: '1m' });
    expect(await preview(cfg)).toMatchObject({ wouldFire: 0, groups: [] });
    // A 5 minute window is still open when they end.
    expect((await preview({ ...cfg, window: '5m' })).wouldFire).toBe(1);
    // The rule's own limit stays when it is lower.
    expect((await preview({ ...cfg, window: '5m', filters: { maxDurationMs: 1000 } })).groups).toEqual([]);
  });

  it('keeps 5 groups and one query', async () => {
    const { preview, scope } = await setup(
      Array.from({ length: 7 }, (_, i) => ({ service: `s${i}`, at: before10(5), count: i + 1 }))
    );
    const spy = vi.spyOn(reservoir, 'aggregateSpans');
    const result = await preview(spanConfig({ measure: 'count', groupBy: ['service'] }));
    expect(result.groupsCapped).toBe(true);
    expect(result.groups.map((g) => g.values)).toEqual([['s6'], ['s5'], ['s4'], ['s3'], ['s2']]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toMatchObject({ projectId: scope.projectId, limit: 5 });
    expect(spy.mock.calls[0][0]).not.toHaveProperty('organizationId');
  });

  it('a bucket without a value holds the run until the no data bound', () => {
    const cfg = { condition: 'above' as const, threshold: 5, forEvaluations: 2 };
    expect(countPreviewFirings(cfg, [9, null, 9], 300)).toBe(1);
    expect(countPreviewFirings(cfg, [9, 9, null, 9, 9], 300)).toBe(1);
    const hour = Array<null>(12).fill(null);
    expect(countPreviewFirings(cfg, [9, ...hour, 9], 300)).toBe(0);
    expect(countPreviewFirings(cfg, [9, 9, ...hour, 9, 9], 300)).toBe(2);
  });
});

describe('POST /api/v1/alerts/span-preview', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify();
    await app.register(contextPlugin);
    await app.register(alertsRoutes, { prefix: '/api/v1/alerts' });
    await app.ready();
  });
  afterAll(() => app.close());

  async function session(userId: string) {
    const token = crypto.randomBytes(32).toString('hex');
    await db.insertInto('sessions').values({ user_id: userId, token, expires_at: new Date(Date.now() + 3_600_000) }).execute();
    return token;
  }
  const post = (token: string | null, payload: unknown) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/alerts/span-preview',
      headers: token ? { authorization: `Bearer ${token}` } : {},
      payload: payload as object,
    });

  it('PV05 answers members, and refuses everything else', async () => {
    const ctx = await createTestContext();
    const other = await createTestContext();
    const token = await session(ctx.user.id);
    const body = { projectId: ctx.project.id, spanConfig: spanConfig({ measure: 'count' }) };

    const ok = await post(token, body);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ bucketSeconds: 300, threshold: 500, wouldFire: 0, groups: [{ values: [] }] });
    expect(await db.selectFrom('alert_rules').select('id').execute()).toEqual([]);

    expect((await post(null, body)).statusCode).toBe(401);
    const foreign = await post(token, { ...body, projectId: other.project.id });
    const unknown = await post(token, { ...body, projectId: crypto.randomUUID() });
    expect([foreign.statusCode, unknown.statusCode]).toEqual([403, 403]);
    expect(foreign.json()).toEqual(unknown.json());

    expect((await post(token, { projectId: 'nope', spanConfig: body.spanConfig })).statusCode).toBe(400);
    const bad = await post(token, { ...body, spanConfig: spanConfig({ filters: { attr: 'free text' } }) });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: 'Validation error', position: 0 });

    await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', ctx.project.id).execute();
    expect((await post(token, body)).statusCode).toBe(403);
  });

  it('PV05 answers 504 on a timeout', async () => {
    const ctx = await createTestContext();
    vi.spyOn(reservoir, 'aggregateSpans').mockRejectedValue(new QueryTimeoutError(30_000));
    const res = await post(await session(ctx.user.id), { projectId: ctx.project.id, spanConfig: spanConfig() });
    expect(res.statusCode).toBe(504);
    expect(res.json()).toEqual({ error: 'This query took too long. Narrow the time range or remove the group-by.' });
  });
});
