import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { sigmaSyncService } from '../../../modules/sigma/sync-service.js';
import {
  truncateAllTables,
  createTestContext,
  createTestSigmaRule,
  createOrgMemberWithSession,
  createTestSession,
} from '../../helpers/index.js';

const YAML = `
title: Role Check Rule
status: stable
level: medium
logsource:
    product: linux
detection:
    selection:
        message|contains: 'suspicious'
    condition: selection
`;

const CONDITIONS = [{ field: 'service', operator: 'equals', values: ['api'] }];
const PACK = 'startup-reliability';

describe('Sigma rule and detection pack writes need an owner or admin', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await build({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    vi.restoreAllMocks();
  });
  beforeEach(async () => {
    await truncateAllTables();
  });

  async function setup() {
    const ctx = await createTestContext();
    const rule = await createTestSigmaRule({ organizationId: ctx.organization.id });
    const member = await createOrgMemberWithSession(ctx.organization.id, 'member');
    const admin = await createOrgMemberWithSession(ctx.organization.id, 'admin');
    return { orgId: ctx.organization.id, rule, member, admin };
  }

  it('a member reads rules but gets 403 on every rule write', async () => {
    const { orgId, rule, member } = await setup();
    const h = member.headers;
    const syncSpy = vi.spyOn(sigmaSyncService, 'syncFromSigmaHQ');

    expect((await app.inject({ method: 'GET', url: `/api/v1/sigma/rules?organizationId=${orgId}`, headers: h })).statusCode).toBe(200);

    const calls = [
      { method: 'POST' as const, url: '/api/v1/sigma/import', payload: { organizationId: orgId, yaml: YAML } },
      { method: 'PATCH' as const, url: `/api/v1/sigma/rules/${rule.id}`, payload: { organizationId: orgId, enabled: false } },
      { method: 'DELETE' as const, url: `/api/v1/sigma/rules/${rule.id}?organizationId=${orgId}` },
      { method: 'POST' as const, url: '/api/v1/sigma/sync', payload: { organizationId: orgId, selection: { categories: ['linux'] } } },
      { method: 'POST' as const, url: '/api/v1/sigma/rules/bulk', payload: { organizationId: orgId, ids: [rule.id], action: 'disable' } },
      { method: 'POST' as const, url: `/api/v1/sigma/rules/${rule.id}/exceptions`, payload: { organizationId: orgId, conditions: CONDITIONS } },
    ];
    for (const c of calls) {
      const res = await app.inject({ ...c, headers: h });
      expect(res.statusCode, `${c.method} ${c.url}`).toBe(403);
    }
    expect(syncSpy).not.toHaveBeenCalled();

    const rows = await db.selectFrom('sigma_rules').select(['id', 'enabled']).where('organization_id', '=', orgId).execute();
    expect(rows).toEqual([{ id: rule.id, enabled: true }]);
  });

  it('shows the whole webhook address of a rule to owners and admins only', async () => {
    const { orgId, rule, member, admin } = await setup();
    const address = 'https://hooks.example.test/services/T000/opaque-part?key=abc';
    await db.updateTable('sigma_rules').set({ webhook_url: address }).where('id', '=', rule.id).execute();
    const read = async (headers: Record<string, string>) => {
      const list = await app.inject({ method: 'GET', url: `/api/v1/sigma/rules?organizationId=${orgId}`, headers });
      const one = await app.inject({ method: 'GET', url: `/api/v1/sigma/rules/${rule.id}?organizationId=${orgId}`, headers });
      return [list.json().rules[0].webhookUrl, one.json().rule.webhookUrl];
    };

    expect(await read(member.headers)).toEqual(['https://hooks.example.test/…', 'https://hooks.example.test/…']);
    expect(await read(admin.headers)).toEqual([address, address]);
  });

  it('a user of another organization changes nothing on bulk, exceptions or rules', async () => {
    const { orgId, rule } = await setup();
    const outsider = await createTestContext();
    const session = await createTestSession(outsider.user.id);
    const h = { Authorization: `Bearer ${session.token}` };

    const calls = [
      { method: 'POST' as const, url: '/api/v1/sigma/rules/bulk', payload: { organizationId: orgId, ids: [rule.id], action: 'disable' } },
      { method: 'POST' as const, url: '/api/v1/sigma/rules/bulk', payload: { organizationId: orgId, ids: [rule.id], action: 'delete' } },
      { method: 'POST' as const, url: `/api/v1/sigma/rules/${rule.id}/exceptions`, payload: { organizationId: orgId, conditions: CONDITIONS } },
    ];
    for (const c of calls) {
      const res = await app.inject({ ...c, headers: h });
      expect(res.statusCode, `${c.method} ${c.url} ${(c.payload as { action?: string }).action ?? ''}`).toBe(403);
    }

    const rows = await db.selectFrom('sigma_rules').select(['id', 'enabled']).where('organization_id', '=', orgId).execute();
    expect(rows).toEqual([{ id: rule.id, enabled: true }]);
    const exceptions = await db.selectFrom('sigma_rule_exceptions').select('id').where('sigma_rule_id', '=', rule.id).execute();
    expect(exceptions).toHaveLength(0);
  });

  it('a member cannot remove an exception, an admin can add and remove one', async () => {
    const { orgId, rule, member, admin } = await setup();
    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/sigma/rules/${rule.id}/exceptions`,
      headers: admin.headers,
      payload: { organizationId: orgId, conditions: CONDITIONS },
    });
    expect(created.statusCode).toBe(201);
    const exceptionId = created.json().exception.id as string;
    const url = `/api/v1/sigma/rules/${rule.id}/exceptions/${exceptionId}?organizationId=${orgId}`;

    expect((await app.inject({ method: 'DELETE', url, headers: member.headers })).statusCode).toBe(403);
    const removed = await app.inject({ method: 'DELETE', url, headers: admin.headers });
    expect(removed.statusCode, removed.body).toBe(200);
  });

  it('an admin imports, toggles, bulk-changes, syncs and deletes', async () => {
    const { orgId, rule, admin } = await setup();
    const h = admin.headers;
    vi.spyOn(sigmaSyncService, 'syncFromSigmaHQ').mockResolvedValueOnce({ imported: 0, warnings: [] } as never);

    const imported = await app.inject({ method: 'POST', url: '/api/v1/sigma/import', headers: h, payload: { organizationId: orgId, yaml: YAML } });
    expect(imported.statusCode).toBe(200);

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/sigma/rules/${rule.id}`,
      headers: h,
      payload: { organizationId: orgId, enabled: false },
    });
    expect(patched.statusCode).toBe(200);

    const bulk = await app.inject({
      method: 'POST',
      url: '/api/v1/sigma/rules/bulk',
      headers: h,
      payload: { organizationId: orgId, ids: [rule.id], action: 'enable' },
    });
    expect(bulk.statusCode).toBe(200);

    const synced = await app.inject({
      method: 'POST',
      url: '/api/v1/sigma/sync',
      headers: h,
      payload: { organizationId: orgId, selection: { categories: ['linux'] } },
    });
    expect(synced.statusCode).toBe(200);

    const deleted = await app.inject({ method: 'DELETE', url: `/api/v1/sigma/rules/${rule.id}?organizationId=${orgId}`, headers: h });
    expect(deleted.statusCode).toBe(200);
  });

  it('detection packs: a member gets 403 on enable, thresholds and disable, an admin succeeds', async () => {
    const { orgId, member, admin } = await setup();
    const base = `/api/v1/detection-packs/${PACK}`;
    const thresholds = { organizationId: orgId, customThresholds: { 'high-error-rate': { level: 'low' } } };

    expect((await app.inject({ method: 'GET', url: `/api/v1/detection-packs?organizationId=${orgId}`, headers: member.headers })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${base}/enable`, headers: member.headers, payload: { organizationId: orgId } })).statusCode).toBe(403);

    expect((await app.inject({ method: 'POST', url: `${base}/enable`, headers: admin.headers, payload: { organizationId: orgId } })).statusCode).toBe(201);

    expect((await app.inject({ method: 'PUT', url: `${base}/thresholds`, headers: member.headers, payload: thresholds })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${base}/disable`, headers: member.headers, payload: { organizationId: orgId } })).statusCode).toBe(403);

    expect((await app.inject({ method: 'PUT', url: `${base}/thresholds`, headers: admin.headers, payload: thresholds })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${base}/disable`, headers: admin.headers, payload: { organizationId: orgId } })).statusCode).toBe(204);
  });
});
