import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { truncateAllTables, createTestContext, createTestProject } from '../../helpers/index.js';
import { redactTarget } from '../../../modules/mcp/views/monitoring.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const MONITORING_TOOLS = [
  'list_monitors',
  'get_monitor',
  'list_status_incidents',
  'get_status_incident',
  'list_maintenances',
  'project_health',
  'list_hardware_hosts',
  'get_hardware_host',
];
const SECRET_TARGET = 'https://user:pass@example.com/health?token=abc';
const SECRET_HEADER = 'Bearer super-secret-header-value';

type Ctx = Awaited<ReturnType<typeof createTestContext>>;

describe('MCP monitoring tools', () => {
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

  async function rpc(headers: Record<string, string>, method: string, params?: unknown) {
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
    const body = await rpc(headers, 'tools/call', { name, arguments: args });
    const text: string = body.result.content[0].text;
    return { isError: body.result.isError === true, text, data: body.result.isError ? null : JSON.parse(text) };
  }

  async function tokenFor(ctx: Ctx, scopes: string[]) {
    const { token } = (await accessTokensService.create({
      ownerType: 'organization',
      organizationId: ctx.organization.id,
      userId: null,
      createdBy: ctx.user.id,
      name: 't',
      scopes: scopes as never,
      allProjects: false,
      projectIds: [ctx.project.id],
      expiresAt: null,
    })) as { token: string };
    return { authorization: `Bearer ${token}` };
  }

  async function addMonitor(ctx: Ctx, over: Record<string, unknown> = {}) {
    const row = await db
      .insertInto('monitors')
      .values({
        organization_id: ctx.organization.id,
        project_id: ctx.project.id,
        name: 'API',
        type: 'http',
        target: SECRET_TARGET,
        http_config: { method: 'GET', expectedStatus: 200, headers: { Authorization: SECRET_HEADER } },
        ...over,
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('monitor_status')
      .values({ monitor_id: row.id, status: 'up', last_checked_at: new Date(), response_time_ms: 120, detail: { daysRemaining: 40 } } as never)
      .execute();
    await db
      .insertInto('monitor_results')
      .values({
        time: new Date(),
        monitor_id: row.id,
        organization_id: ctx.organization.id,
        project_id: ctx.project.id,
        status: 'up',
        response_time_ms: 120,
        status_code: 200,
      } as never)
      .execute();
    return row.id;
  }

  async function addStatusIncident(ctx: Ctx) {
    const row = await db
      .insertInto('status_incidents')
      .values({ organization_id: ctx.organization.id, project_id: ctx.project.id, title: 'Degraded API' } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('status_incident_updates')
      .values({ incident_id: row.id, status: 'investigating', message: 'Looking into it' } as never)
      .execute();
    return row.id;
  }

  async function addMaintenance(ctx: Ctx) {
    const row = await db
      .insertInto('scheduled_maintenances')
      .values({
        organization_id: ctx.organization.id,
        project_id: ctx.project.id,
        title: 'DB upgrade',
        scheduled_start: new Date(Date.now() + 3600_000),
        scheduled_end: new Date(Date.now() + 7200_000),
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function addHost(ctx: Ctx) {
    const row = await db
      .insertInto('hardware_hosts')
      .values({ organization_id: ctx.organization.id, project_id: ctx.project.id, host_name: 'srv-1' } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  it('reduces targets to scheme and host', () => {
    expect(redactTarget(SECRET_TARGET)).toBe('https://example.com');
    expect(redactTarget('http://host.example:8080/a?b=c#d')).toBe('http://host.example:8080');
    expect(redactTarget('db.internal:5432')).toBe('db.internal');
    expect(redactTarget('user:pw@db.internal:5432/x')).toBe('db.internal');
    expect(redactTarget('[::1]:443')).toBe('[::1]');
    expect(redactTarget('example.com')).toBe('example.com');
    expect(redactTarget('https://%zz:secret@')).not.toContain('secret');
    expect(redactTarget(null)).toBeNull();
    expect(redactTarget(['host secret', 'foo'].join(String.fromCharCode(10)))).toBe('host');
    expect(redactTarget('my heartbeat token abc')).toBe('my');
    expect(redactTarget('tok=abc/def xyz')).toBe('');
    expect(redactTarget('a b')).not.toContain(' ');
  });

  it('lists the tools only with the monitoring scope, never for API keys', async () => {
    const ctx = await createTestContext();
    const names = async (headers: Record<string, string>): Promise<string[]> =>
      (await rpc(headers, 'tools/list')).result.tools.map((t: { name: string }) => t.name);

    const withScope = await names(await tokenFor(ctx, ['monitoring']));
    for (const n of MONITORING_TOOLS) expect(withScope).toContain(n);
    const without = await names(await tokenFor(ctx, ['logs']));
    for (const n of MONITORING_TOOLS) expect(without).not.toContain(n);
    const key = await names({ 'x-api-key': ctx.apiKey.plainKey });
    for (const n of MONITORING_TOOLS) expect(key).not.toContain(n);
  });

  it('never leaks target secrets or headers from monitor tools', async () => {
    const ctx = await createTestContext();
    const id = await addMonitor(ctx);
    const headers = await tokenFor(ctx, ['monitoring']);

    const list = await call(headers, 'list_monitors', {});
    const detail = await call(headers, 'get_monitor', { monitorId: id });
    expect(list.isError).toBe(false);
    expect(detail.isError).toBe(false);
    for (const text of [list.text, detail.text]) {
      expect(text).not.toContain('pass');
      expect(text).not.toContain('token=abc');
      expect(text).not.toContain('/health');
      expect(text).not.toContain(SECRET_HEADER);
      expect(text).not.toContain('user:');
    }
    expect(list.data.monitors[0].target).toBe('https://example.com');
    expect(list.data.monitors[0].httpConfig).toEqual({ method: 'GET', expectedStatus: 200 });
    expect(detail.data.monitor.status.detail).toEqual({ daysRemaining: 40 });
    expect(detail.data.results.length).toBe(1);
    expect(detail.data.uptime.windows ?? detail.data.uptime['24h']).toBeDefined();
  });

  it('isolates monitors, status incidents, maintenances and hosts by project and organization', async () => {
    const ctx = await createTestContext();
    const other = await createTestContext();
    const headers = await tokenFor(ctx, ['monitoring']);

    const foreign = {
      monitor: await addMonitor(other),
      incident: await addStatusIncident(other),
      maintenance: await addMaintenance(other),
      host: await addHost(other),
    };
    // Same organization, different project (not reachable by the token).
    const sibling = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const siblingMonitor = await db
      .insertInto('monitors')
      .values({ organization_id: ctx.organization.id, project_id: sibling.id, name: 'S', type: 'http', target: 'https://s.example' } as never)
      .returning('id')
      .executeTakeFirstOrThrow();

    for (const id of [foreign.monitor, siblingMonitor.id]) {
      const r = await call(headers, 'get_monitor', { monitorId: id });
      expect(r.isError).toBe(true);
      expect(r.text).toBe('Monitor not found or not accessible');
    }
    const inc = await call(headers, 'get_status_incident', { incidentId: foreign.incident });
    expect(inc.isError).toBe(true);
    expect(inc.text).toBe('Status incident not found or not accessible');
    const host = await call(headers, 'get_hardware_host', { hostId: foreign.host });
    expect(host.isError).toBe(true);
    expect(host.text).toContain('not found or not accessible');

    // A foreign project id is refused on every tool.
    for (const name of ['list_monitors', 'list_status_incidents', 'list_maintenances', 'project_health', 'list_hardware_hosts']) {
      const r = await call(headers, name, { projectId: other.project.id });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('not accessible');
    }
    const m = await call(headers, 'list_maintenances', {});
    expect(m.data.maintenances).toEqual([]);
    expect(foreign.maintenance).toBeTruthy();
  });

  it('returns own status incidents, maintenances, health and hosts', async () => {
    const ctx = await createTestContext();
    const headers = await tokenFor(ctx, ['monitoring']);
    const incident = await addStatusIncident(ctx);
    await addMaintenance(ctx);
    const host = await addHost(ctx);

    const incidents = await call(headers, 'list_status_incidents', {});
    expect(incidents.data.incidents.map((i: { id: string }) => i.id)).toEqual([incident]);
    const one = await call(headers, 'get_status_incident', { incidentId: incident });
    expect(one.data.updates[0].message).toBe('Looking into it');

    const maint = await call(headers, 'list_maintenances', {});
    expect(maint.data.maintenances.length).toBe(1);

    const health = await call(headers, 'project_health', {});
    expect(health.isError).toBe(false);
    expect(health.data.status).toBeDefined();
    expect(health.text).not.toContain('healthChannelIds');
    expect(Object.keys(health.data).sort()).toEqual(['checks', 'issues', 'lastEventAt', 'silentEnabled', 'silentMinutes', 'status']);
    expect(Object.keys(health.data.checks).sort()).toEqual(['piiRejected24h', 'receiving', 'revokedKey24h', 'skew']);

    const hosts = await call(headers, 'list_hardware_hosts', {});
    expect(hosts.data.hosts.map((h: { id: string }) => h.id)).toEqual([host]);
    const detail = await call(headers, 'get_hardware_host', { hostId: host });
    expect(detail.data.host.hostName).toBe('srv-1');
  });

  it('rejects calls without the scope', async () => {
    const ctx = await createTestContext();
    const headers = await tokenFor(ctx, ['logs']);
    const r = await call(headers, 'list_monitors', {});
    expect(r.isError).toBe(true);
  });
});
