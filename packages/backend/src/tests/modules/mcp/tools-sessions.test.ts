import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { capabilities } from '../../../capabilities/index.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { auditLogService } from '../../../modules/audit-log/service.js';
import { truncateAllTables, createTestContext } from '../../helpers/index.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const SESSION_TOOLS = ['list_sessions', 'get_session_events', 'web_vitals_summary'];

type Ctx = Awaited<ReturnType<typeof createTestContext>>;

describe('MCP session tools', () => {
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

  async function tokenFor(ctx: Ctx, scopes: string[], owner: 'organization' | 'user' = 'organization') {
    const { token, record } = (await accessTokensService.create({
      ownerType: owner,
      organizationId: owner === 'organization' ? ctx.organization.id : null,
      userId: owner === 'user' ? ctx.user.id : null,
      createdBy: ctx.user.id,
      name: 't',
      scopes: scopes as never,
      allProjects: owner === 'user' ? true : false,
      projectIds: owner === 'user' ? [] : [ctx.project.id],
      expiresAt: null,
    })) as { token: string; record?: { id: string } };
    return { headers: { authorization: `Bearer ${token}` }, id: record?.id };
  }

  async function sessionLog(ctx: Ctx, sessionId: string, extra: Record<string, unknown> = {}) {
    await db
      .insertInto('logs')
      .values({
        project_id: ctx.project.id,
        service: 'web',
        level: 'info',
        message: 'click',
        time: new Date(),
        session_id: sessionId,
        ...extra,
      } as never)
      .execute();
  }

  async function vitalLog(ctx: Ctx, metric: string, value: number, route: string) {
    await db
      .insertInto('logs')
      .values({
        project_id: ctx.project.id,
        service: 'web',
        level: 'info',
        message: 'vital',
        time: new Date(),
        metadata: { performance: { metric, value }, page: { pathname: route } },
      } as never)
      .execute();
  }

  async function flushAudit() {
    await (auditLogService as unknown as { flush(): Promise<void> }).flush();
  }

  it('lists the tools only for a token with the sessions scope, never for API keys', async () => {
    const ctx = await createTestContext();
    const withScope = await tokenFor(ctx, ['sessions']);
    const names: string[] = (await rpc(withScope.headers, 'tools/list')).result.tools.map((t: { name: string }) => t.name);
    for (const n of SESSION_TOOLS) expect(names).toContain(n);

    const without = await tokenFor(ctx, ['logs']);
    const names2: string[] = (await rpc(without.headers, 'tools/list')).result.tools.map((t: { name: string }) => t.name);
    for (const n of SESSION_TOOLS) expect(names2).not.toContain(n);

    const keyNames: string[] = (await rpc({ 'x-api-key': ctx.apiKey.plainKey }, 'tools/list')).result.tools.map(
      (t: { name: string }) => t.name,
    );
    for (const n of SESSION_TOOLS) expect(keyNames).not.toContain(n);
  });

  it('lists sessions and events of the own project and isolates other projects', async () => {
    const ctx = await createTestContext();
    const other = await createTestContext();
    await sessionLog(ctx, 'sess-own', { message: 'a'.repeat(3000) });
    await sessionLog(ctx, 'sess-own', { level: 'error', message: 'boom' });
    await sessionLog(other, 'sess-foreign');
    const { headers } = await tokenFor(ctx, ['sessions']);

    const list = await call(headers, 'list_sessions', {});
    expect(list.isError).toBe(false);
    expect(list.data.sessions.map((s: { sessionId: string }) => s.sessionId)).toEqual(['sess-own']);
    expect(list.data.sessions[0].eventCount).toBe(2);
    const errs = await call(headers, 'list_sessions', { hasErrors: false });
    expect(errs.data.sessions).toEqual([]);

    const events = await call(headers, 'get_session_events', { sessionId: 'sess-own' });
    expect(events.isError).toBe(false);
    expect(events.data.events.length).toBe(2);
    expect(JSON.stringify(events.data.events)).toContain('truncated');

    const foreign = await call(headers, 'get_session_events', { sessionId: 'sess-foreign' });
    expect(foreign.isError).toBe(true);
    const wrong = await call(headers, 'list_sessions', { projectId: other.project.id });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain('not accessible');
    const wrongVitals = await call(headers, 'web_vitals_summary', { projectId: other.project.id });
    expect(wrongVitals.isError).toBe(true);
  });

  it('summarizes web vitals', async () => {
    const ctx = await createTestContext();
    await vitalLog(ctx, 'LCP', 1000, '/home');
    await vitalLog(ctx, 'LCP', 5000, '/home');
    const { headers } = await tokenFor(ctx, ['sessions']);
    const r = await call(headers, 'web_vitals_summary', {});
    expect(r.isError).toBe(false);
    expect(r.data.sampleCount).toBe(2);
    expect(r.data.metrics.find((m: { name: string }) => m.name === 'LCP').samples).toBe(2);
    expect(r.data.routes[0].route).toBe('/home');

    for (let i = 0; i < 25; i++) await vitalLog(ctx, 'LCP', 1000, `/page-${String.fromCharCode(97 + i)}`);
    const many = await call(headers, 'web_vitals_summary', {});
    expect(many.data.routes).toHaveLength(20);
  });

  it('writes the same audit rows as the routes, tagged with via mcp', async () => {
    const ctx = await createTestContext();
    await sessionLog(ctx, 'sess-audit');
    const { headers, id } = await tokenFor(ctx, ['sessions'], 'user');
    await call(headers, 'list_sessions', {});
    await call(headers, 'get_session_events', { sessionId: 'sess-audit' });
    await flushAudit();

    const rows = (
      await db
        .selectFrom('audit_log')
        .selectAll()
        .where('action', 'in', ['data.sessions_listed', 'data.session_events_viewed'])
        .execute()
    ).filter((r) => (r.metadata as Record<string, unknown>)?.accessTokenId === id);
    expect(id).toBeTruthy();
    expect(rows.map((r) => r.action).sort()).toEqual(['data.session_events_viewed', 'data.sessions_listed']);
    for (const row of rows) {
      expect(row.user_id).toBe(ctx.user.id);
      expect(row.organization_id).toBe(ctx.organization.id);
      expect((row.metadata as Record<string, unknown>).via).toBe('mcp');
    }
  });

  it('records no user for an organization-owned token', async () => {
    const ctx = await createTestContext();
    await sessionLog(ctx, 'sess-org');
    const { headers, id } = await tokenFor(ctx, ['sessions']);
    await call(headers, 'list_sessions', {});
    await flushAudit();
    const rows = (
      await db.selectFrom('audit_log').selectAll().where('action', '=', 'data.sessions_listed').execute()
    ).filter((r) => (r.metadata as Record<string, unknown>)?.accessTokenId === id);
    expect(rows.length).toBe(1);
    expect(rows[0].user_id).toBeNull();
    expect(rows[0].organization_id).toBe(ctx.organization.id);
  });

  it('rejects a window over 31 days in every session tool', async () => {
    const ctx = await createTestContext();
    const { headers } = await tokenFor(ctx, ['sessions']);
    const to = new Date();
    const from = new Date(to.getTime() - 40 * 24 * 3600 * 1000);
    for (const name of ['list_sessions', 'web_vitals_summary']) {
      const r = await call(headers, name, { from: from.toISOString(), to: to.toISOString() });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('31 days');
    }
  });
  it('reports the feature as not enabled when sessions.enabled or web_vitals.enabled is off', async () => {
    const ctx = await createTestContext();
    await sessionLog(ctx, 'sess-hidden');
    const { headers } = await tokenFor(ctx, ['sessions']);
    const setSwitch = async (key: string, enabled: boolean) => {
      await db.deleteFrom('organization_entitlements').where('capability', '=', key).execute();
      await db
        .insertInto('organization_entitlements')
        .values({ organization_id: ctx.organization.id, capability: key, enabled, limit_value: null } as never)
        .execute();
      capabilities.invalidate(ctx.organization.id);
    };

    await setSwitch('sessions.enabled', false);
    for (const [name, args] of [['list_sessions', {}], ['get_session_events', { sessionId: 'sess-hidden' }]] as const) {
      const r = await call(headers, name, args);
      expect(r.isError).toBe(true);
      expect(r.text).toContain('not enabled');
      expect(r.text).not.toContain('sess-hidden');
    }
    // the other switch is independent
    expect((await call(headers, 'web_vitals_summary', {})).isError).toBe(false);

    await setSwitch('sessions.enabled', true);
    await setSwitch('web_vitals.enabled', false);
    const vitals = await call(headers, 'web_vitals_summary', {});
    expect(vitals.isError).toBe(true);
    expect(vitals.text).toContain('not enabled');
    expect((await call(headers, 'list_sessions', {})).data.sessions.length).toBe(1);
  });
});
