import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import patternRoutes from '../../../modules/correlation/pattern-routes.js';
import { patternRegistry } from '../../../modules/correlation/pattern-registry.js';
import { contextPlugin } from '../../../context/index.js';
import { capabilities } from '../../../capabilities/index.js';
import { createTestContext, createTestSession } from '../../helpers/index.js';

type Ctx = Awaited<ReturnType<typeof createTestContext>>;

let app: FastifyInstance;
let ctx: Ctx;
let token: string;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function setEntitlement(orgId: string, capability: string, limit: number) {
  await db
    .insertInto('organization_entitlements')
    .values({ organization_id: orgId, capability, enabled: null, limit_value: limit })
    .execute();
  capabilities.invalidate(orgId);
}

async function insertPattern(c: Ctx, name: string) {
  return db
    .insertInto('identifier_patterns')
    .values({
      organization_id: c.organization.id,
      name,
      display_name: name,
      pattern: '\\bCUST-[0-9]+\\b',
      field_names: [],
      enabled: true,
      priority: 50,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

function create(c: Ctx, t: string, extra: Record<string, unknown> = {}) {
  return app.inject({
    method: 'POST',
    url: `/v1/patterns?organizationId=${c.organization.id}`,
    headers: auth(t),
    payload: {
      name: 'new_pattern',
      displayName: 'New pattern',
      pattern: '\\bNEW-[0-9]+\\b',
      ...extra,
    },
  });
}

beforeAll(async () => {
  app = Fastify();
  await app.register(contextPlugin);
  await app.register(patternRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  ctx = await createTestContext();
  token = (await createTestSession(ctx.user.id)).token;
  capabilities.invalidate(ctx.organization.id);
});

describe('correlation.max_custom_patterns enforcement', () => {
  it('blocks creation at the limit', async () => {
    await setEntitlement(ctx.organization.id, 'correlation.max_custom_patterns', 1);
    await insertPattern(ctx, 'existing');
    const res = await create(ctx, token);
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe('capability.correlation.max_custom_patterns.limit_reached');
  });

  it('does not count the default patterns', async () => {
    await setEntitlement(ctx.organization.id, 'correlation.max_custom_patterns', 1);
    expect(patternRegistry.getDefaultPatterns().length).toBeGreaterThan(0);
    expect(await patternRegistry.countCustomPatterns(ctx.organization.id)).toBe(0);
    const res = await create(ctx, token);
    expect(res.statusCode).toBe(201);
  });

  it('counts disabled patterns', async () => {
    await setEntitlement(ctx.organization.id, 'correlation.max_custom_patterns', 1);
    const p = await insertPattern(ctx, 'existing');
    await db.updateTable('identifier_patterns').set({ enabled: false }).where('id', '=', p.id).execute();
    const res = await create(ctx, token);
    expect(res.statusCode).toBe(403);
  });

  it('allows creation under the limit', async () => {
    await setEntitlement(ctx.organization.id, 'correlation.max_custom_patterns', 2);
    await insertPattern(ctx, 'existing');
    const res = await create(ctx, token);
    expect(res.statusCode).toBe(201);
  });

  it('is unlimited by default', async () => {
    await insertPattern(ctx, 'a');
    await insertPattern(ctx, 'b');
    const res = await create(ctx, token);
    expect(res.statusCode).toBe(201);
  });

  it('is isolated per organization', async () => {
    await setEntitlement(ctx.organization.id, 'correlation.max_custom_patterns', 1);
    await insertPattern(ctx, 'existing');
    const ctxB = await createTestContext();
    const tokenB = (await createTestSession(ctxB.user.id)).token;
    capabilities.invalidate(ctxB.organization.id);
    const res = await create(ctxB, tokenB);
    expect(res.statusCode).toBe(201);
  });

  it('still updates a pattern when the organization is over the limit', async () => {
    await insertPattern(ctx, 'one');
    const second = await insertPattern(ctx, 'two');
    await setEntitlement(ctx.organization.id, 'correlation.max_custom_patterns', 1);
    const res = await app.inject({
      method: 'PUT',
      url: `/v1/patterns/${second.id}?organizationId=${ctx.organization.id}`,
      headers: auth(token),
      payload: { displayName: 'Renamed' },
    });
    expect(res.statusCode).toBe(200);
  });
});
