import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { truncateAllTables, createTestContext, createTestProject, createOrgMemberWithSession } from '../../helpers/index.js';

describe('Customize opens the copy that exists', () => {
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

  async function setup() {
    const ctx = await createTestContext();
    const admin = await createOrgMemberWithSession(ctx.organization.id, 'admin');
    const customize = (headers: Record<string, string>, name = 'web-1', organizationId = ctx.organization.id) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/metrics/sources/host/${name}/customize`,
        headers,
        payload: { organizationId },
      });
    const dashboards = () =>
      db.selectFrom('custom_dashboards').selectAll().where('organization_id', '=', ctx.organization.id).execute();
    return { ctx, admin, customize, dashboards };
  }

  it('creates one dashboard from two clicks at the same time', async () => {
    const { admin, customize, dashboards } = await setup();
    const [a, b] = await Promise.all([customize(admin.headers), customize(admin.headers)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
    expect(a.json().dashboardId).toBe(b.json().dashboardId);
    expect(await dashboards()).toHaveLength(1);
  });

  it('reopens it after a rename, also for a colleague, and keeps sources apart', async () => {
    const { ctx, admin, customize, dashboards } = await setup();
    const first = (await customize(admin.headers)).json().dashboardId;
    await db.updateTable('custom_dashboards').set({ name: 'My web server' }).where('id', '=', first).execute();

    const colleague = await createOrgMemberWithSession(ctx.organization.id, 'member');
    const again = await customize(colleague.headers);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ dashboardId: first, existing: true });
    expect((await customize(admin.headers, 'web-2')).json().dashboardId).not.toBe(first);
    expect(await dashboards()).toHaveLength(2);
  });

  it('creates a new one once the copy is deleted, and never opens a colleague personal copy', async () => {
    const { ctx, admin, customize } = await setup();
    const first = (await customize(admin.headers)).json().dashboardId;
    await db.updateTable('custom_dashboards').set({ is_personal: true }).where('id', '=', first).execute();

    const colleague = await createOrgMemberWithSession(ctx.organization.id, 'member');
    const theirs = await customize(colleague.headers);
    expect(theirs.statusCode).toBe(201);
    expect(theirs.json().dashboardId).not.toBe(first);

    await db.deleteFrom('custom_dashboards').where('id', '=', first).execute();
    // The colleague's shared copy is the one left.
    expect((await customize(admin.headers)).json().dashboardId).toBe(theirs.json().dashboardId);
  });

  it('recognises a copy made before the upgrade', async () => {
    const { admin, customize, dashboards } = await setup();
    const first = (await customize(admin.headers)).json().dashboardId;
    await db.updateTable('custom_dashboards').set({ source_ref: null }).where('id', '=', first).execute();
    expect((await customize(admin.headers)).json().dashboardId).toBe(first);
    expect(await dashboards()).toHaveLength(1);
  });

  it('never crosses organizations', async () => {
    const { admin, customize } = await setup();
    const mine = (await customize(admin.headers)).json().dashboardId;
    const other = await createTestContext();
    const stranger = await createOrgMemberWithSession(other.organization.id, 'admin');
    const theirs = await customize(stranger.headers, 'web-1', other.organization.id);
    expect(theirs.statusCode).toBe(201);
    expect(theirs.json().dashboardId).not.toBe(mine);
  });

  it('keeps one copy per project selection', async () => {
    const { ctx, admin, dashboards } = await setup();
    const second = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const customize = (projectIds: string[] | null) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/metrics/sources/host/web-1/customize',
        headers: admin.headers,
        payload: { organizationId: ctx.organization.id, projectIds },
      });
    const all = (await customize(null)).json().dashboardId;
    const one = (await customize([ctx.project.id])).json().dashboardId;
    const both = (await customize([ctx.project.id, second.id])).json().dashboardId;
    expect(new Set([all, one, both]).size).toBe(3);
    const names = new Map((await dashboards()).map((d) => [d.id, d.name]));
    expect(names.get(all)).toBe('web-1 resources');
    expect(names.get(one)).toBe(`web-1 resources (${ctx.project.name})`);
    expect(names.get(both)).toBe('web-1 resources (2 projects)');
    // The order of a selection does not matter.
    expect((await customize([second.id, ctx.project.id])).json()).toEqual({ dashboardId: both, existing: true });
    expect((await customize([ctx.project.id])).json().dashboardId).toBe(one);
    expect(await dashboards()).toHaveLength(3);
  });
});
