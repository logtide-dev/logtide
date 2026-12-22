import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { resetPriceCache, utcDay } from '../../../modules/ai-prices/service.js';
import { createOrgMemberWithSession, createTestContext, createTestSession, createTestSpan } from '../../helpers/index.js';
import { tier } from './fixtures.js';

const URL = '/api/v1/ai-prices';

describe('AI price routes', () => {
  let app: any;
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  let owner: Record<string, string>;

  const read = (headers = owner, organizationId = ctx.organization.id) =>
    request(app.server).get(URL).query({ organizationId }).set(headers);
  const put = (body: Record<string, unknown>, headers = owner) =>
    request(app.server).put(URL).set(headers).send({ organizationId: ctx.organization.id, ...body });
  const remove = (query: Record<string, unknown>, headers = owner) =>
    request(app.server).delete(URL).query({ organizationId: ctx.organization.id, ...query } as any).set(headers);
  const mine = { provider: 'testco', model: 'big', tiers: [tier(1, 2)] };

  beforeEach(async () => {
    if (!app) {
      app = await build();
      await app.ready();
    }
    await db.deleteFrom('ai_prices').execute();
    resetPriceCache();
    ctx = await createTestContext();
    owner = { Authorization: `Bearer ${(await createTestSession(ctx.user.id)).token}` };
    await createTestSpan({
      projectId: ctx.project.id,
      organizationId: ctx.organization.id,
      startTime: new Date(Date.now() - 60_000),
      attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'testco', 'gen_ai.request.model': 'big' },
    });
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  it('lists the models seen, with no price until one is set', async () => {
    const before = (await read().expect(200)).body;
    expect(before.models).toEqual([{ provider: 'testco', model: 'big', calls: 1, price: null, custom: false }]);
    await put(mine).expect(200);
    const [model] = (await read().expect(200)).body.models;
    expect(model).toMatchObject({ custom: true, price: { source: 'organization', validFrom: utcDay(new Date()), tiers: [tier(1, 2)] } });
  });

  it('shows a shipped price with its source', async () => {
    await createTestSpan({
      projectId: ctx.project.id,
      organizationId: ctx.organization.id,
      startTime: new Date(Date.now() - 60_000),
      attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'openai', 'gen_ai.request.model': 'gpt-4o-mini' },
    });
    const models = (await read().expect(200)).body.models;
    expect(models.find((m: any) => m.model === 'gpt-4o-mini').price.source).toBe('bundled');
  });

  it('keeps a model with a price of its own that was not seen', async () => {
    await put({ ...mine, model: 'unused' }).expect(200);
    const models = (await read().expect(200)).body.models;
    expect(models.find((m: any) => m.model === 'unused')).toMatchObject({ calls: 0, custom: true });
  });

  it('lets owners and admins change prices and members only read them', async () => {
    const member = (await createOrgMemberWithSession(ctx.organization.id, 'member')).headers;
    const admin = (await createOrgMemberWithSession(ctx.organization.id, 'admin')).headers;
    await read(member).expect(200);
    await put(mine, member).expect(403);
    await remove({ provider: 'testco', model: 'big' }, member).expect(403);
    await put(mine, admin).expect(200);
    await remove({ provider: 'testco', model: 'big' }, admin).expect(200);
    await remove({ provider: 'testco', model: 'big' }, admin).expect(404);
  });

  it('is closed to other organizations, without a session and to API keys', async () => {
    const other = await createTestContext();
    const stranger = { Authorization: `Bearer ${(await createTestSession(other.user.id)).token}` };
    await read(stranger).expect(404);
    await put(mine, stranger).expect(404);
    await remove({ model: 'big' }, stranger).expect(404);
    await request(app.server).get(URL).query({ organizationId: ctx.organization.id }).expect(401);
    await request(app.server).get(URL).query({ organizationId: ctx.organization.id }).set('x-api-key', ctx.apiKey.plainKey).expect(401);
    // Their own list never shows this organization's prices or models.
    await put(mine).expect(200);
    expect((await read(stranger, other.organization.id).expect(200)).body.models).toEqual([]);
  });

  it('refuses a price that cannot be applied', async () => {
    await put({ ...mine, tiers: [] }).expect(400);
    await put({ ...mine, tiers: [tier(-1, 1)] }).expect(400);
    await put({ ...mine, tiers: [tier(1, 1_000_000)] }).expect(400);
    await put({ ...mine, tiers: [tier(1, 1, { minInput: 5 })] }).expect(400);
    await put({ ...mine, tiers: [tier(1, 1), tier(2, 2)] }).expect(400);
    await put({ ...mine, validFrom: '2026-02-30' }).expect(400);
    await put({ ...mine, model: '' }).expect(400);
    await read(owner, 'nope').expect(400);
    const tooManySizes = Array.from({ length: 8 }, (_, i) => tier(1, 1, { minInput: i }));
    for (let n = 0; n < 7; n++) {
      await put({ ...mine, model: `m${n}`, tiers: tooManySizes.map((t) => ({ ...t, minInput: t.minInput && t.minInput + n * 10 })) }).expect(200);
    }
    await put({ ...mine, model: 'over', tiers: tooManySizes.map((t) => ({ ...t, minInput: t.minInput && t.minInput + 1000 })) }).expect(400);
    expect(await db.selectFrom('ai_price_overrides').select('model').where('model', '=', 'over').execute()).toEqual([]);
  });

  it('still shows and edits the prices of the organization when the spans cannot be read', async () => {
    await put({ ...mine, model: 'kept' }).expect(200);
    const read$ = vi.spyOn(reservoir, 'getSpanModels').mockRejectedValue(new Error('timeout'));
    const body = (await read().expect(200)).body;
    expect(body.seenUnavailable).toBe(true);
    expect(body.models.map((m: any) => [m.model, m.custom])).toEqual([['kept', true]]);
    await put(mine).expect(200);
    read$.mockRestore();
    expect((await read().expect(200)).body.seenUnavailable).toBe(false);
  });

  it('reads the spans once for a few minutes, not again after each change', async () => {
    const spy = vi.spyOn(reservoir, 'getSpanModels');
    await read().expect(200);
    await put(mine).expect(200);
    const [model] = (await read().expect(200)).body.models;
    expect(model).toMatchObject({ calls: 1, custom: true });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('takes a date of a sensible year only', async () => {
    await put({ ...mine, validFrom: '1999-12-31' }).expect(400);
    await put({ ...mine, validFrom: '9999-01-01' }).expect(400);
    await put({ ...mine, validFrom: '2000-01-01' }).expect(200);
  });

  it('writes the changes to the audit log', async () => {
    await put(mine).expect(200);
    await remove({ provider: 'testco', model: 'big' }).expect(200);
    const rows = await db
      .selectFrom('audit_log')
      .select('action')
      .where('organization_id', '=', ctx.organization.id)
      .where('action', 'like', 'aiprice.%')
      .orderBy('action')
      .execute();
    expect(rows.map((r) => r.action)).toEqual(['aiprice.removed', 'aiprice.updated']);
  });
});
