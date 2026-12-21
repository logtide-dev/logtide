import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import {
  truncateAllTables,
  createTestContext,
  createTestAlertRule,
  createOrgMemberWithSession,
} from '../../helpers/index.js';

describe('alert rule writes need an owner or admin', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await build();
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await truncateAllTables();
  });

  const rulePayload = (organizationId: string, projectId: string, name: string) => ({
    organizationId,
    projectId,
    name,
    level: ['error'],
    threshold: 5,
    timeWindow: 10,
  });

  it('a member reads rules but gets 403 on create, update, snooze and delete', async () => {
    const ctx = await createTestContext();
    const member = await createOrgMemberWithSession(ctx.organization.id, 'member');
    const rule = await createTestAlertRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });
    const org = `organizationId=${ctx.organization.id}`;

    const list = await app.inject({ method: 'GET', url: `/api/v1/alerts?${org}`, headers: member.headers });
    expect(list.statusCode).toBe(200);

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/alerts',
      headers: member.headers,
      payload: rulePayload(ctx.organization.id, ctx.project.id, 'by member'),
    });
    expect(created.statusCode).toBe(403);

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/v1/alerts/${rule.id}?${org}`,
      headers: member.headers,
      payload: { name: 'renamed by member' },
    });
    expect(updated.statusCode).toBe(403);

    const snoozed = await app.inject({
      method: 'POST',
      url: `/api/v1/alerts/${rule.id}/snooze?${org}`,
      headers: member.headers,
      payload: { until: new Date(Date.now() + 3_600_000).toISOString() },
    });
    expect(snoozed.statusCode).toBe(403);

    const deleted = await app.inject({ method: 'DELETE', url: `/api/v1/alerts/${rule.id}?${org}`, headers: member.headers });
    expect(deleted.statusCode).toBe(403);

    const rows = await db.selectFrom('alert_rules').select(['id', 'name']).where('organization_id', '=', ctx.organization.id).execute();
    expect(rows).toEqual([{ id: rule.id, name: rule.name }]);
  });

  it('an admin creates, updates, snoozes and deletes', async () => {
    const ctx = await createTestContext();
    const admin = await createOrgMemberWithSession(ctx.organization.id, 'admin');
    const org = `organizationId=${ctx.organization.id}`;

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/alerts',
      headers: admin.headers,
      payload: rulePayload(ctx.organization.id, ctx.project.id, 'by admin'),
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().alertRule.id as string;

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/v1/alerts/${id}?${org}`,
      headers: admin.headers,
      payload: { name: 'renamed by admin' },
    });
    expect(updated.statusCode).toBe(200);

    const snoozed = await app.inject({
      method: 'POST',
      url: `/api/v1/alerts/${id}/snooze?${org}`,
      headers: admin.headers,
      payload: { until: new Date(Date.now() + 3_600_000).toISOString() },
    });
    expect(snoozed.statusCode).toBe(200);
    const unsnoozed = await app.inject({ method: 'DELETE', url: `/api/v1/alerts/${id}/snooze?${org}`, headers: admin.headers });
    expect(unsnoozed.statusCode).toBe(200);

    const deleted = await app.inject({ method: 'DELETE', url: `/api/v1/alerts/${id}?${org}`, headers: admin.headers });
    expect(deleted.statusCode).toBe(204);
  });
});
