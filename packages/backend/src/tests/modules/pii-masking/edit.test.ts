import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import piiMaskingRoutes from '../../../modules/pii-masking/routes.js';
import { PiiMaskingService } from '../../../modules/pii-masking/service.js';
import { BUILTIN_FIELD_RULES } from '../../../modules/pii-masking/built-in-rules.js';
import { contextPlugin } from '../../../context/index.js';
import { capabilities } from '../../../capabilities/index.js';
import { truncateAllTables, createTestContext, createTestSession } from '../../helpers/index.js';

describe('editing masking rules', () => {
  let app: FastifyInstance;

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
    await truncateAllTables();
  });

  async function setup() {
    const ctx = await createTestContext();
    const session = await createTestSession(ctx.user.id);
    const headers = { Authorization: `Bearer ${session.token}` };
    const shipped = BUILTIN_FIELD_RULES[0];
    const row = await db
      .insertInto('pii_masking_rules')
      .values({
        organization_id: ctx.organization.id,
        project_id: null,
        name: shipped.name,
        display_name: shipped.displayName,
        pattern_type: 'field_name',
        regex_pattern: null,
        field_names: shipped.fieldNames,
        action: 'redact',
        enabled: true,
        priority: 50,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const put = (payload: object) =>
      app.inject({
        method: 'PUT',
        url: `/v1/pii-masking/rules/${row.id}?organizationId=${ctx.organization.id}`,
        headers,
        payload,
      });
    const stored = () => db.selectFrom('pii_masking_rules').selectAll().where('id', '=', row.id).executeTakeFirstOrThrow();
    return { ctx, shipped, id: row.id, put, stored };
  }

  async function capCustomRules(organizationId: string, limit: number) {
    await db
      .insertInto('organization_entitlements')
      .values({ organization_id: organizationId, capability: 'pii.max_custom_rules', enabled: null, limit_value: limit })
      .execute();
    capabilities.invalidate(organizationId);
  }

  it('counts a built-in rule that turns custom against the plan limit', async () => {
    const { ctx, shipped, put, stored } = await setup();
    await capCustomRules(ctx.organization.id, 0);

    const res = await put({ fieldNames: ['only_this'] });

    expect(res.statusCode).toBe(403);
    expect((await stored()).field_names).toEqual(shipped.fieldNames);
    // Still a setting of the built-in rule: not counted.
    expect((await put({ action: 'mask', fieldNames: shipped.fieldNames })).statusCode).toBe(200);
  });

  it('records an edit as an edit, and a switch as a switch', async () => {
    const { id, shipped, put } = await setup();
    await put({ enabled: true, action: 'mask', fieldNames: shipped.fieldNames });
    await put({ enabled: false });
    const audit = await db.selectFrom('audit_log').select('action').where('resource_id', '=', id).orderBy('time', 'asc').execute();
    expect(audit.map((a) => a.action)).toEqual(['rule.updated', 'rule.disabled']);
  });

  it('applies a change saved by another process at once, though the rules are cached', async () => {
    const { ctx, id } = await setup();
    const ingesting = new PiiMaskingService();
    const saving = new PiiMaskingService();
    const masked = async () => {
      const logs = [{ time: new Date().toISOString(), service: 's', level: 'info' as const, message: 'm', metadata: { custom_secret: 'visible' } }];
      await ingesting.maskLogBatch(logs, ctx.organization.id, ctx.project.id);
      return logs[0].metadata.custom_secret !== 'visible';
    };
    expect(await masked()).toBe(false);

    await saving.updateRule(id, ctx.organization.id, { fieldNames: ['custom_secret'] });

    expect(await masked()).toBe(true);
  });

  it('refuses a write on a rule changed since it was opened, and says what it is now', async () => {
    const { shipped, put, stored } = await setup();
    const opened = {
      displayName: shipped.displayName,
      description: null,
      regexPattern: null,
      fieldNames: shipped.fieldNames,
      action: 'redact',
      enabled: true,
      priority: 50,
    };
    await db.updateTable('pii_masking_rules').set({ action: 'hash' }).execute();

    const res = await put({ priority: 10, expected: opened });

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('hash');
    expect(res.json().current).toMatchObject({ action: 'hash', priority: 50 });
    expect((await stored()).priority).toBe(50);
    expect((await put({ priority: 10, expected: { ...opened, action: 'hash' } })).statusCode).toBe(200);
    expect(await stored()).toMatchObject({ priority: 10, action: 'hash' });
  });
});
