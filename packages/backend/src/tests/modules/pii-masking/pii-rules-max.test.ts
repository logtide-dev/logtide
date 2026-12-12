import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import piiMaskingRoutes from '../../../modules/pii-masking/routes.js';
import { piiMaskingService } from '../../../modules/pii-masking/service.js';
import { BUILTIN_FIELD_RULES } from '../../../modules/pii-masking/built-in-rules.js';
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

async function insertRule(
  c: Ctx,
  patternType: 'builtin' | 'custom' | 'field_name',
  name: string
) {
  return db
    .insertInto('pii_masking_rules')
    .values({
      organization_id: c.organization.id,
      project_id: null,
      name,
      display_name: name,
      pattern_type: patternType,
      regex_pattern: patternType === 'custom' ? 'abc[0-9]+' : null,
      field_names: patternType === 'field_name' ? ['secret'] : [],
      action: 'mask',
      enabled: true,
      priority: 50,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

function create(c: Ctx, t: string, extra: Record<string, unknown> = {}) {
  return app.inject({
    method: 'POST',
    url: `/v1/pii-masking/rules?organizationId=${c.organization.id}`,
    headers: auth(t),
    payload: {
      name: 'new_rule',
      displayName: 'New rule',
      patternType: 'custom',
      regexPattern: 'xyz[0-9]+',
      action: 'mask',
      ...extra,
    },
  });
}

beforeAll(async () => {
  app = Fastify();
  await app.register(contextPlugin);
  await app.register(piiMaskingRoutes);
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

describe('pii.max_custom_rules enforcement', () => {
  it('blocks a custom rule at the limit', async () => {
    await setEntitlement(ctx.organization.id, 'pii.max_custom_rules', 1);
    await insertRule(ctx, 'custom', 'existing');
    const res = await create(ctx, token);
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe('capability.pii.max_custom_rules.limit_reached');
  });

  it('blocks a field_name rule at the limit', async () => {
    await setEntitlement(ctx.organization.id, 'pii.max_custom_rules', 1);
    await insertRule(ctx, 'field_name', 'existing');
    const res = await create(ctx, token, {
      name: 'fields',
      patternType: 'field_name',
      regexPattern: undefined,
      fieldNames: ['x'],
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe('capability.pii.max_custom_rules.limit_reached');
  });

  it('does not count builtin rows and does not block creating one', async () => {
    await setEntitlement(ctx.organization.id, 'pii.max_custom_rules', 1);
    await insertRule(ctx, 'custom', 'existing');
    await insertRule(ctx, 'builtin', 'email');
    expect(await piiMaskingService.countCustomRules(ctx.organization.id)).toBe(1);
    const res = await create(ctx, token, {
      name: 'credit_card',
      patternType: 'builtin',
      regexPattern: undefined,
    });
    expect(res.statusCode).toBe(201);
  });

  it('turns on the built-in sensitive_fields rule at limit 0 without using a slot', async () => {
    await setEntitlement(ctx.organization.id, 'pii.max_custom_rules', 0);
    const shipped = BUILTIN_FIELD_RULES.find((r) => r.name === 'sensitive_fields')!;
    const res = await create(ctx, token, {
      name: 'sensitive_fields',
      displayName: shipped.displayName,
      patternType: 'field_name',
      regexPattern: undefined,
      fieldNames: shipped.fieldNames,
    });
    expect(res.statusCode).toBe(201);
    expect(await piiMaskingService.countCustomRules(ctx.organization.id)).toBe(0);
  });

  it('counts a builtin-typed row that carries its own field names as custom', async () => {
    await setEntitlement(ctx.organization.id, 'pii.max_custom_rules', 0);
    const res = await create(ctx, token, {
      name: 'sensitive_fields',
      patternType: 'builtin',
      regexPattern: undefined,
      fieldNames: ['my_own_field'],
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe('capability.pii.max_custom_rules.limit_reached');
  });

  it('counts a field_name row named like a built-in but with other field names as custom', async () => {
    await setEntitlement(ctx.organization.id, 'pii.max_custom_rules', 0);
    const res = await create(ctx, token, {
      name: 'sensitive_fields',
      patternType: 'field_name',
      regexPattern: undefined,
      fieldNames: ['my_own_field'],
    });
    expect(res.statusCode).toBe(403);
  });

  it('counts a project-scoped custom rule toward the organization limit', async () => {
    await setEntitlement(ctx.organization.id, 'pii.max_custom_rules', 1);
    await db
      .insertInto('pii_masking_rules')
      .values({
        organization_id: ctx.organization.id,
        project_id: ctx.project.id,
        name: 'scoped',
        display_name: 'scoped',
        pattern_type: 'custom',
        regex_pattern: 'abc[0-9]+',
        field_names: [],
        action: 'mask',
        enabled: true,
        priority: 50,
      })
      .execute();
    expect(await piiMaskingService.countCustomRules(ctx.organization.id)).toBe(1);
    const res = await create(ctx, token);
    expect(res.statusCode).toBe(403);
  });

  it('allows creation under the limit', async () => {
    await setEntitlement(ctx.organization.id, 'pii.max_custom_rules', 2);
    await insertRule(ctx, 'custom', 'existing');
    const res = await create(ctx, token);
    expect(res.statusCode).toBe(201);
  });

  it('is unlimited by default', async () => {
    await insertRule(ctx, 'custom', 'a');
    await insertRule(ctx, 'custom', 'b');
    await insertRule(ctx, 'field_name', 'c');
    const res = await create(ctx, token);
    expect(res.statusCode).toBe(201);
  });

  it('is isolated per organization', async () => {
    await setEntitlement(ctx.organization.id, 'pii.max_custom_rules', 1);
    await insertRule(ctx, 'custom', 'existing');
    const ctxB = await createTestContext();
    const tokenB = (await createTestSession(ctxB.user.id)).token;
    capabilities.invalidate(ctxB.organization.id);
    const res = await create(ctxB, tokenB);
    expect(res.statusCode).toBe(201);
  });

  it('still updates a rule when the organization is over the limit', async () => {
    await insertRule(ctx, 'custom', 'one');
    const second = await insertRule(ctx, 'custom', 'two');
    await setEntitlement(ctx.organization.id, 'pii.max_custom_rules', 1);
    const res = await app.inject({
      method: 'PUT',
      url: `/v1/pii-masking/rules/${second.id}?organizationId=${ctx.organization.id}`,
      headers: auth(token),
      payload: { displayName: 'Renamed' },
    });
    expect(res.statusCode).toBe(200);
  });
});
