import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { MonitorService } from '../../../modules/monitoring/service.js';
import { enqueueStatusSubscriberNotification } from '../../../queue/jobs/monitor-status-subscribers.js';
import { truncateAllTables, createTestContext, createTestProject, createTestUser } from '../../helpers/index.js';

vi.mock('../../../queue/jobs/monitor-status-subscribers.js', () => ({
  enqueueStatusSubscriberNotification: vi.fn().mockResolvedValue(undefined),
}));

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const monitors = new MonitorService(db);

const start = () => new Date(Date.now() + 3_600_000).toISOString();
const end = () => new Date(Date.now() + 7_200_000).toISOString();

describe('MCP monitoring write tools', () => {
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
    vi.mocked(enqueueStatusSubscriberNotification).mockClear();
  });

  async function raw(headers: Record<string, string>, method: string, params?: unknown) {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { ...MCP_HEADERS, ...headers },
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  async function call(headers: Record<string, string>, name: string, args: Record<string, unknown> = {}) {
    const body = await raw(headers, 'tools/call', { name, arguments: args });
    if (body.error) return { isError: true, text: String(body.error.message), data: null };
    const text: string = body.result.content[0].text;
    const isError = body.result.isError === true;
    return { isError, text, data: isError ? null : JSON.parse(text) };
  }

  type Ctx = Awaited<ReturnType<typeof createTestContext>>;

  async function orgToken(ctx: Ctx, over: { write?: boolean; projectIds?: string[] } = {}) {
    const { token } = await accessTokensService.create({
      ownerType: 'organization',
      organizationId: ctx.organization.id,
      userId: null,
      createdBy: ctx.user.id,
      name: 't',
      scopes: ['logs', 'monitoring'],
      writeScopes: over.write === false ? [] : ['monitoring'],
      allProjects: over.projectIds === undefined,
      projectIds: over.projectIds ?? [],
      expiresAt: null,
    });
    return { authorization: `Bearer ${token}` };
  }

  async function userToken(userId: string, projectIds?: string[]) {
    const { token } = await accessTokensService.create({
      ownerType: 'user',
      organizationId: null,
      userId,
      createdBy: userId,
      name: 'p',
      scopes: ['logs', 'monitoring'],
      writeScopes: ['monitoring'],
      allProjects: projectIds === undefined,
      projectIds: projectIds ?? [],
      expiresAt: null,
    });
    return { authorization: `Bearer ${token}` };
  }

  async function memberOf(ctx: Ctx, role: 'member' | 'admin') {
    const user = await createTestUser({ email: `${role}-${Math.random().toString(36).slice(2)}@example.com` });
    await db
      .insertInto('organization_members')
      .values({ organization_id: ctx.organization.id, user_id: user.id, role })
      .execute();
    return user;
  }

  async function addMonitor(ctx: Ctx, projectId = ctx.project.id) {
    return monitors.createMonitor({
      organizationId: ctx.organization.id,
      projectId,
      name: 'API',
      type: 'http',
      target: 'https://user:secret@api.example.com/health?token=abc',
    });
  }

  const maintenance = (ctx: Ctx, extra: Record<string, unknown> = {}) => ({
    projectId: ctx.project.id,
    title: 'Planned upgrade',
    scheduledStart: start(),
    scheduledEnd: end(),
    ...extra,
  });

  async function maintenanceCount(organizationId: string) {
    const rows = await db.selectFrom('scheduled_maintenances').select('id').where('organization_id', '=', organizationId).execute();
    return rows.length;
  }

  describe('set_monitor_enabled', () => {
    it('refuses a member personal token and lets an admin pause', async () => {
      const ctx = await createTestContext();
      const m = await addMonitor(ctx);
      const member = await memberOf(ctx, 'member');
      const refused = await call(await userToken(member.id), 'set_monitor_enabled', { monitorId: m.id, enabled: false });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain('owner or admin');
      const row = await db.selectFrom('monitors').select('enabled').where('id', '=', m.id).executeTakeFirstOrThrow();
      expect(row.enabled).toBe(true);

      const admin = await memberOf(ctx, 'admin');
      const ok = await call(await userToken(admin.id), 'set_monitor_enabled', { monitorId: m.id, enabled: false });
      expect(ok.isError).toBe(false);
      expect(ok.data.monitor.enabled).toBe(false);
    });

    it('pauses then resumes a monitor, changes only enabled and writes mcp audit rows', async () => {
      const ctx = await createTestContext();
      const m = await addMonitor(ctx);
      const h = await orgToken(ctx);

      const paused = await call(h, 'set_monitor_enabled', { monitorId: m.id, enabled: false });
      expect(paused.isError).toBe(false);
      expect(paused.data.monitor).toMatchObject({ id: m.id, enabled: false, target: expect.not.stringContaining('secret') });
      expect(paused.text).not.toContain('token=abc');
      const resumed = await call(h, 'set_monitor_enabled', { monitorId: m.id, enabled: true });
      expect(resumed.data.monitor.enabled).toBe(true);

      const row = await db.selectFrom('monitors').selectAll().where('id', '=', m.id).executeTakeFirstOrThrow();
      expect(row.target).toBe('https://user:secret@api.example.com/health?token=abc');
      expect(row.name).toBe('API');

      const audit = await db
        .selectFrom('audit_log')
        .selectAll()
        .where('action', '=', 'monitor.updated')
        .where('organization_id', '=', ctx.organization.id)
        .orderBy('time', 'asc')
        .execute();
      expect(audit).toHaveLength(2);
      expect(audit[0].resource_id).toBe(m.id);
      expect(audit[0].metadata).toMatchObject({ via: 'mcp', enabled: false, updatedFields: ['enabled'] });
    });

    it('has only monitorId, projectId and enabled, and rejects anything else', async () => {
      const ctx = await createTestContext();
      const m = await addMonitor(ctx);
      const h = await orgToken(ctx);
      const listed = await raw(h, 'tools/list');
      const tool = (listed.result.tools as { name: string; inputSchema: { properties: Record<string, unknown> } }[]).find(
        (t) => t.name === 'set_monitor_enabled',
      )!;
      expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(['enabled', 'monitorId', 'projectId']);
      expect(listed.result.tools.find((t: { name: string }) => t.name === 'set_monitor_enabled').description).toContain('resolves its open incident');

      const res = await call(h, 'set_monitor_enabled', { monitorId: m.id, enabled: false, target: 'https://evil.example.com' });
      expect(res.isError).toBe(true);
      const row = await db.selectFrom('monitors').select(['enabled', 'target']).where('id', '=', m.id).executeTakeFirstOrThrow();
      expect(row.enabled).toBe(true);
      expect(row.target).toContain('api.example.com');
    });

    it('does not reach a monitor of another project or organization', async () => {
      const ctx = await createTestContext();
      const hidden = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      const inHidden = await addMonitor(ctx, hidden.id);
      const other = await createTestContext();
      const foreign = await addMonitor(other);
      const h = await orgToken(ctx, { projectIds: [ctx.project.id] });
      for (const m of [inHidden, foreign]) {
        const res = await call(h, 'set_monitor_enabled', { monitorId: m.id, enabled: false });
        expect(res.isError).toBe(true);
        expect(res.text).toContain('not found or not accessible');
      }
      const rows = await db.selectFrom('monitors').select('enabled').execute();
      expect(rows.every((r) => r.enabled === true)).toBe(true);
    });

    it('is not offered to a read-only token', async () => {
      const ctx = await createTestContext();
      const m = await addMonitor(ctx);
      const h = await orgToken(ctx, { write: false });
      const names = ((await raw(h, 'tools/list')).result.tools as { name: string }[]).map((t) => t.name);
      for (const n of ['set_monitor_enabled', 'create_maintenance', 'update_maintenance']) expect(names).not.toContain(n);
      const res = await call(h, 'set_monitor_enabled', { monitorId: m.id, enabled: false });
      expect(res.isError).toBe(true);
      const row = await db.selectFrom('monitors').select('enabled').where('id', '=', m.id).executeTakeFirstOrThrow();
      expect(row.enabled).toBe(true);
    });
  });

  describe('maintenances', () => {
    it('refuses a member personal token and writes nothing', async () => {
      const ctx = await createTestContext();
      const member = await memberOf(ctx, 'member');
      const res = await call(await userToken(member.id), 'create_maintenance', maintenance(ctx));
      expect(res.isError).toBe(true);
      expect(res.text).toContain('owner or admin');
      expect(await maintenanceCount(ctx.organization.id)).toBe(0);
      expect(enqueueStatusSubscriberNotification).not.toHaveBeenCalled();
    });

    it('create_maintenance accepts autoUpdateStatus', async () => {
      const ctx = await createTestContext();
      const admin = await memberOf(ctx, 'admin');
      const res = await call(await userToken(admin.id), 'create_maintenance', maintenance(ctx, { autoUpdateStatus: false }));
      expect(res.isError).toBe(false);
      const row = await db.selectFrom('scheduled_maintenances').selectAll().executeTakeFirstOrThrow();
      expect(row.auto_update_status).toBe(false);
    });

    it('lets an admin schedule one, enqueues the subscriber notification and records the creator', async () => {
      const ctx = await createTestContext();
      const admin = await memberOf(ctx, 'admin');
      const m = await addMonitor(ctx);
      const res = await call(await userToken(admin.id), 'create_maintenance', maintenance(ctx, { monitorIds: [m.id], description: 'Db move' }));
      expect(res.isError).toBe(false);
      expect(res.data.maintenance).toMatchObject({ title: 'Planned upgrade', status: 'scheduled', monitorIds: [m.id], projectId: ctx.project.id });

      const row = await db.selectFrom('scheduled_maintenances').selectAll().executeTakeFirstOrThrow();
      expect(row.created_by).toBe(admin.id);
      expect(enqueueStatusSubscriberNotification).toHaveBeenCalledTimes(1);
      expect(enqueueStatusSubscriberNotification).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'maintenance_scheduled', organizationId: ctx.organization.id, projectId: ctx.project.id, title: 'Planned upgrade' }),
      );
      const audit = await db.selectFrom('audit_log').selectAll().where('action', '=', 'maintenance.created').executeTakeFirst();
      expect(audit?.resource_id).toBe(row.id);
      expect(audit?.metadata).toMatchObject({ via: 'mcp', title: 'Planned upgrade' });

      const list = await call(await orgToken(ctx), 'list_maintenances', { projectId: ctx.project.id });
      expect(list.data.maintenances.map((x: { id: string }) => x.id)).toContain(row.id);
    });

    it('lets an organization token schedule one with no creator', async () => {
      const ctx = await createTestContext();
      const res = await call(await orgToken(ctx), 'create_maintenance', maintenance(ctx));
      expect(res.isError).toBe(false);
      const row = await db.selectFrom('scheduled_maintenances').selectAll().executeTakeFirstOrThrow();
      expect(row.created_by).toBeNull();
    });

    it('refuses an end before the start and creates nothing', async () => {
      const ctx = await createTestContext();
      const res = await call(await orgToken(ctx), 'create_maintenance', maintenance(ctx, { scheduledStart: end(), scheduledEnd: start() }));
      expect(res.isError).toBe(true);
      expect(res.text).toContain('End time must be after start time');
      expect(await maintenanceCount(ctx.organization.id)).toBe(0);
      expect(enqueueStatusSubscriberNotification).not.toHaveBeenCalled();
    });

    it('refuses a project it does not reach and monitors of another project', async () => {
      const ctx = await createTestContext();
      const other = await createTestContext();
      const second = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      const h = await orgToken(ctx);
      const foreignProject = await call(h, 'create_maintenance', maintenance(ctx, { projectId: other.project.id }));
      expect(foreignProject.isError).toBe(true);
      expect(foreignProject.text).toContain('not found or not accessible');

      const elsewhere = await addMonitor(ctx, second.id);
      const wrongMonitor = await call(h, 'create_maintenance', maintenance(ctx, { monitorIds: [elsewhere.id] }));
      expect(wrongMonitor.isError).toBe(true);
      expect(await maintenanceCount(ctx.organization.id)).toBe(0);
      expect(enqueueStatusSubscriberNotification).not.toHaveBeenCalled();
    });

    it('updates a maintenance without notifying and refuses a member', async () => {
      const ctx = await createTestContext();
      const h = await orgToken(ctx);
      const created = await call(h, 'create_maintenance', maintenance(ctx));
      const id = created.data.maintenance.id as string;
      vi.mocked(enqueueStatusSubscriberNotification).mockClear();

      const res = await call(h, 'update_maintenance', { maintenanceId: id, title: 'Renamed', status: 'in_progress' });
      expect(res.isError).toBe(false);
      expect(res.data.maintenance).toMatchObject({ title: 'Renamed', status: 'in_progress' });
      expect(enqueueStatusSubscriberNotification).not.toHaveBeenCalled();
      const audit = await db.selectFrom('audit_log').selectAll().where('action', '=', 'maintenance.updated').executeTakeFirst();
      expect(audit?.metadata).toMatchObject({ via: 'mcp', updatedFields: ['title', 'status'] });

      const member = await memberOf(ctx, 'member');
      const refused = await call(await userToken(member.id), 'update_maintenance', { maintenanceId: id, title: 'Hacked' });
      expect(refused.isError).toBe(true);
      const row = await db.selectFrom('scheduled_maintenances').select('title').where('id', '=', id).executeTakeFirstOrThrow();
      expect(row.title).toBe('Renamed');
    });

    it('checks the window the maintenance will have, not only the dates named', async () => {
      const ctx = await createTestContext();
      const h = await orgToken(ctx);
      const created = await call(h, 'create_maintenance', maintenance(ctx));
      const id = created.data.maintenance.id as string;
      const res = await call(h, 'update_maintenance', { maintenanceId: id, scheduledStart: new Date(Date.now() + 86_400_000).toISOString() });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('End time must be after start time');
    });

    it('does not reach a maintenance of an unreachable project', async () => {
      const ctx = await createTestContext();
      const hidden = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      const full = await orgToken(ctx);
      const created = await call(full, 'create_maintenance', maintenance(ctx, { projectId: hidden.id }));
      const id = created.data.maintenance.id as string;
      const partial = await orgToken(ctx, { projectIds: [ctx.project.id] });
      const res = await call(partial, 'update_maintenance', { maintenanceId: id, title: 'Changed' });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('not found or not accessible');
      const row = await db.selectFrom('scheduled_maintenances').select('title').where('id', '=', id).executeTakeFirstOrThrow();
      expect(row.title).toBe('Planned upgrade');
    });
  });
});
