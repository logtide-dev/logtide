import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { sql } from 'kysely';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { resetPriceCache, utcDay } from '../../../modules/ai-prices/service.js';
import { createTestContext, createTestSpan } from '../../helpers/index.js';
import { tier } from './fixtures.js';

const HOUR = 3_600_000;
const CONV = 'gen_ai.conversation.id';

describe('AI call cost of conversations and spans', () => {
  let app: any;
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  /** Noon of today and of yesterday, UTC: two price days. */
  let today: number;
  let yesterday: number;

  const win = (extra: Record<string, unknown> = {}) => ({
    projectId: ctx.project.id,
    from: new Date(yesterday - 24 * HOUR).toISOString(),
    to: new Date(today + 24 * HOUR).toISOString(),
    ...extra,
  });
  const get = (path: string, query: Record<string, unknown>) =>
    request(app.server).get(path).query(query as any).set('x-api-key', ctx.apiKey.plainKey);
  const list = () => get('/api/v1/spans/conversations', win()).expect(200);

  const call = (at: number, id: string, traceId: string, model: string, input: number, extra: Record<string, unknown> = {}) =>
    createTestSpan({
      projectId: ctx.project.id,
      organizationId: ctx.organization.id,
      startTime: new Date(at),
      traceId,
      attributes: {
        [CONV]: id,
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'testco',
        'gen_ai.request.model': model,
        'gen_ai.usage.input_tokens': input,
        'gen_ai.usage.output_tokens': 0,
        ...extra,
      },
    });

  const override = (organizationId: string, model: string, validFrom: string, ...tiers: ReturnType<typeof tier>[]) =>
    db
      .insertInto('ai_price_overrides')
      .values({ organization_id: organizationId, provider: 'testco', model, valid_from: validFrom, tiers: JSON.stringify(tiers) })
      .execute();

  beforeEach(async () => {
    if (!app) {
      app = await build();
      await app.ready();
    }
    await db.deleteFrom('ai_prices').execute();
    resetPriceCache();
    ctx = await createTestContext();
    const now = new Date();
    today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12);
    yesterday = today - 24 * HOUR;
    await override(ctx.organization.id, 'big', utcDay(new Date(yesterday)), tier(1, 1), tier(3, 3, { minInput: 1_000_000 }));
    await override(ctx.organization.id, 'big', utcDay(new Date(today)), tier(2, 2), tier(6, 6, { minInput: 1_000_000 }));
    await override(ctx.organization.id, 'embed', utcDay(new Date(yesterday)), tier(0.5, 0));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  /** Yesterday 1$, today 2$, over the threshold 12$, an embedding 0.5$ and an unknown model. */
  const seed = async () => {
    await call(yesterday, 'a', 't1', 'big', 1_000_000);
    await call(today, 'a', 't2', 'big', 1_000_000);
    await call(today, 'a', 't2', 'big', 2_000_000);
    await call(today, 'a', 't2', 'embed', 1_000_000, { 'gen_ai.operation.name': 'embeddings' });
    await call(today, 'a', 't2', 'mystery', 10);
    await call(today, 'b', 't3', 'mystery', 10);
  };

  it('costs each conversation of a page with one read of the usage', async () => {
    await seed();
    const read = vi.spyOn(reservoir, 'getSpanTokenUsage');
    const { conversations } = (await list()).body;
    const byId = new Map(conversations.map((c: any) => [c.id, c]));
    expect((byId.get('a') as any).cost).toEqual({
      usd: 15.5, partial: true, missingModels: ['mystery'], unpricedTokens: false, missingUsage: false, sampled: false, cacheOutsideInput: false,
    });
    expect((byId.get('b') as any).cost).toEqual({
      usd: null, partial: true, missingModels: ['mystery'], unpricedTokens: false, missingUsage: false, sampled: false, cacheOutsideInput: false,
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('costs the summary and each turn with one read', async () => {
    await seed();
    const read = vi.spyOn(reservoir, 'getSpanTokenUsage');
    const body = (await get('/api/v1/spans/conversations/turns', win({ id: 'a' })).expect(200)).body;
    expect(body.summary.cost.usd).toBe(15.5);
    expect(body.turns.map((t: any) => [t.traceId, t.cost.usd, t.cost.partial])).toEqual([['t1', 1, false], ['t2', 14.5, true]]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('marks the cost of a sampled conversation and of its sampled turns as partial', async () => {
    await call(today, 's', 'ts1', 'big', 1000);
    await call(today, 's', 'ts2', 'big', 1000);
    await sql`UPDATE spans SET sample_weight = 5 WHERE trace_id = 'ts1' AND project_id = ${ctx.project.id}`.execute(db);
    const [conversation] = (await list()).body.conversations;
    expect(conversation.cost).toMatchObject({ partial: true, sampled: true });
    const body = (await get('/api/v1/spans/conversations/turns', win({ id: 's' })).expect(200)).body;
    expect(body.summary.cost).toMatchObject({ partial: true, sampled: true });
    expect(body.turns.map((t: any) => [t.traceId, t.cost.partial, t.cost.sampled])).toEqual([['ts1', true, true], ['ts2', false, false]]);
  });

  it('keeps the numbers and shows no cost when the usage cannot be read', async () => {
    await seed();
    vi.spyOn(reservoir, 'getSpanTokenUsage').mockRejectedValue(new Error('down'));
    const { conversations } = (await list()).body;
    expect(conversations.map((c: any) => c.cost)).toEqual([null, null]);
    expect(conversations.find((c: any) => c.id === 'b')).toMatchObject({ calls: 1, inputTokens: 10 });
  });

  it('never applies the prices of another organization', async () => {
    const other = await createTestContext();
    await override(other.organization.id, 'mystery', utcDay(new Date(yesterday)), tier(1000, 1000));
    await override(other.organization.id, 'big', utcDay(new Date(today)), tier(1000, 1000));
    await seed();
    const { conversations } = (await list()).body;
    expect(conversations.find((c: any) => c.id === 'a').cost.usd).toBe(15.5);
    expect(conversations.find((c: any) => c.id === 'b').cost.usd).toBeNull();
  });

  it('uses a downloaded price for a model the organization did not price', async () => {
    await db
      .insertInto('ai_prices')
      .values({ provider: 'testco', model: 'mystery', valid_from: utcDay(new Date(today)), tiers: JSON.stringify([tier(100_000, 0)]) })
      .execute();
    resetPriceCache();
    await seed();
    const { conversations } = (await list()).body;
    expect(conversations.find((c: any) => c.id === 'b').cost).toMatchObject({ usd: 1, partial: false });
  });

  it('gives the cost of each model call of a trace, and of no other span', async () => {
    await seed();
    await createTestSpan({ projectId: ctx.project.id, organizationId: ctx.organization.id, startTime: new Date(today), traceId: 't2', attributes: { http: 'x' } });
    const { costs } = (await get('/api/v1/spans/costs', { projectId: ctx.project.id, traceId: 't2' }).expect(200)).body;
    expect(Object.values(costs).map((c: any) => c.usd).sort((a: any, b: any) => (a ?? -1) - (b ?? -1))).toEqual([null, 0.5, 2, 12]);
  });

  it('refuses the costs of a trace without access to its project', async () => {
    const other = await createTestContext();
    await request(app.server).get('/api/v1/spans/costs').query({ projectId: ctx.project.id, traceId: 't2' }).expect(401);
    await get('/api/v1/spans/costs', { projectId: other.project.id, traceId: 't2' }).expect(403);
  });
});
