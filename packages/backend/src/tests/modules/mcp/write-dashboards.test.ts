import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { capabilities } from '../../../capabilities/facade.js';
import { truncateAllTables, createTestContext, createTestProject } from '../../helpers/index.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

describe('MCP dashboard and saved search write tools', () => {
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

  async function personal(ctx: Ctx, over: { write?: boolean; projectIds?: string[] } = {}) {
    const { token } = await accessTokensService.create({
      ownerType: 'user',
      organizationId: null,
      userId: ctx.user.id,
      createdBy: ctx.user.id,
      name: 'p',
      scopes: ['logs', 'dashboards'],
      writeScopes: over.write === false ? [] : ['dashboards'],
      allProjects: over.projectIds === undefined,
      projectIds: over.projectIds ?? [],
      expiresAt: null,
    });
    return { authorization: `Bearer ${token}` };
  }

  async function orgToken(ctx: Ctx) {
    const { token } = await accessTokensService.create({
      ownerType: 'organization',
      organizationId: ctx.organization.id,
      userId: null,
      createdBy: ctx.user.id,
      name: 't',
      scopes: ['logs', 'dashboards'],
      writeScopes: ['dashboards'],
      allProjects: true,
      projectIds: [],
      expiresAt: null,
    });
    return { authorization: `Bearer ${token}` };
  }

  /** Organization with projects A, B and C, plus a personal token reaching A and B only. */
  async function partialReach() {
    const ctx = await createTestContext();
    const b = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const c = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const partial = await personal(ctx, { projectIds: [ctx.project.id, b.id] });
    return { ctx, a: ctx.project, b, c, partial };
  }

  const timeSeries = (projectId: string | null) => ({
    type: 'time_series',
    title: 'Errors',
    source: 'logs',
    projectId,
    interval: '24h',
    levels: ['error'],
    service: null,
  });

  const metricsPanel = (projectIds: string[] | null) => ({
    type: 'metrics',
    title: 'CPU',
    source: 'metrics',
    timeRange: '24h',
    query: {
      projectIds,
      queries: [{ id: 'A', metricName: 'system.cpu.utilization', aggregation: 'avg', filters: [], groupBy: [] }],
      formulas: [],
      interval: 'auto',
      compareTo: 'none',
      display: 'lines',
    },
  });

  async function dashboardCount(organizationId: string) {
    const rows = await db.selectFrom('custom_dashboards').select('id').where('organization_id', '=', organizationId).execute();
    return rows.length;
  }
  async function panelsOf(id: string): Promise<unknown[]> {
    const row = await db.selectFrom('custom_dashboards').select('panels').where('id', '=', id).executeTakeFirstOrThrow();
    return (typeof row.panels === 'string' ? JSON.parse(row.panels) : row.panels) as unknown[];
  }
  async function searchCount(organizationId: string) {
    const rows = await db.selectFrom('saved_searches').select('id').where('organization_id', '=', organizationId).execute();
    return rows.length;
  }

  describe('create_dashboard', () => {
    it('creates a shared project dashboard with panels, never personal, and audits it', async () => {
      const ctx = await createTestContext();
      const res = await call(await personal(ctx), 'create_dashboard', {
        projectId: ctx.project.id,
        name: 'Ops',
        panels: [{ config: timeSeries(ctx.project.id) }, { config: timeSeries(null), layout: { w: 4, h: 2 } }],
      });
      expect(res.isError).toBe(false);
      expect(res.data.dashboard).toMatchObject({ name: 'Ops', projectId: ctx.project.id, isPersonal: false });
      expect(res.data.dashboard.panels).toHaveLength(2);
      expect(res.data.dashboard.panels[1].layout).toMatchObject({ w: 4, h: 2 });
      expect(res.data.dashboard.panels[1].layout.y).toBe(res.data.dashboard.panels[0].layout.h);

      const row = await db.selectFrom('custom_dashboards').selectAll().where('id', '=', res.data.dashboard.id).executeTakeFirstOrThrow();
      expect(row.is_personal).toBe(false);
      expect(row.created_by).toBe(ctx.user.id);
      const audit = await db.selectFrom('audit_log').selectAll().where('action', '=', 'dashboard.created').executeTakeFirst();
      expect(audit?.resource_id).toBe(row.id);
      expect(audit?.metadata).toMatchObject({ via: 'mcp', name: 'Ops' });
    });

    it('gives an organization token the personal-token message and writes nothing', async () => {
      const ctx = await createTestContext();
      const res = await call(await orgToken(ctx), 'create_dashboard', { projectId: ctx.project.id, name: 'Ops' });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('personal access tokens only');
      expect(await dashboardCount(ctx.organization.id)).toBe(0);
    });

    it('refuses an organization-wide dashboard for partial reach and an unreachable project', async () => {
      const { ctx, c, partial } = await partialReach();
      const wide = await call(partial, 'create_dashboard', { name: 'Wide' });
      expect(wide.isError).toBe(true);
      expect(wide.text).toContain('every project of the organization');
      const hidden = await call(partial, 'create_dashboard', { projectId: c.id, name: 'Hidden' });
      expect(hidden.isError).toBe(true);
      expect(hidden.text).toContain('not found or not accessible');
      expect(await dashboardCount(ctx.organization.id)).toBe(0);
    });

    it('creates an organization-wide dashboard with full reach', async () => {
      const ctx = await createTestContext();
      const res = await call(await personal(ctx), 'create_dashboard', { name: 'Wide' });
      expect(res.isError).toBe(false);
      expect(res.data.dashboard.projectId).toBeNull();
    });

    it('refuses at dashboards.max_custom and creates nothing', async () => {
      const ctx = await createTestContext();
      await db
        .insertInto('organization_entitlements')
        .values({ organization_id: ctx.organization.id, capability: 'dashboards.max_custom', enabled: null, limit_value: 1 })
        .execute();
      capabilities.invalidate(ctx.organization.id);
      const h = await personal(ctx);
      expect((await call(h, 'create_dashboard', { name: 'One' })).isError).toBe(false);
      const second = await call(h, 'create_dashboard', { name: 'Two' });
      expect(second.isError).toBe(true);
      expect(await dashboardCount(ctx.organization.id)).toBe(1);
    });

    it('refuses a panel that points at an unreachable project and creates nothing', async () => {
      const { ctx, a, c, partial } = await partialReach();
      for (const config of [timeSeries(c.id), metricsPanel([a.id, c.id])]) {
        const res = await call(partial, 'create_dashboard', { projectId: a.id, name: 'Bad', panels: [{ config }] });
        expect(res.isError).toBe(true);
        expect(res.text).toContain('not found or not accessible');
      }
      expect(await dashboardCount(ctx.organization.id)).toBe(0);
    });

    it('refuses an invalid panel config and a project of another organization', async () => {
      const ctx = await createTestContext();
      const other = await createTestContext();
      const h = await personal(ctx);
      const invalid = await call(h, 'create_dashboard', { name: 'Bad', panels: [{ config: { type: 'nope' } }] });
      expect(invalid.isError).toBe(true);
      expect(invalid.text).toContain('Invalid panel config');
      const foreign = await call(h, 'create_dashboard', { name: 'Bad', panels: [{ config: timeSeries(other.project.id) }] });
      expect(foreign.isError).toBe(true);
      expect(await dashboardCount(ctx.organization.id)).toBe(0);
      expect(await dashboardCount(other.organization.id)).toBe(0);
    });

    it('rejects unknown properties such as isPersonal', async () => {
      const ctx = await createTestContext();
      const res = await call(await personal(ctx), 'create_dashboard', { name: 'Mine', isPersonal: true });
      expect(res.isError).toBe(true);
      expect(await dashboardCount(ctx.organization.id)).toBe(0);
    });

    it('is not offered to a read-only token', async () => {
      const ctx = await createTestContext();
      const h = await personal(ctx, { write: false });
      const names = ((await raw(h, 'tools/list')).result.tools as { name: string }[]).map((t) => t.name);
      for (const n of ['create_dashboard', 'add_dashboard_panel', 'create_saved_search']) expect(names).not.toContain(n);
      for (const [name, args] of [
        ['create_dashboard', { name: 'x' }],
        ['create_saved_search', { name: 'x', state: { q: '', projectIds: [] } }],
      ] as const) {
        expect((await call(h, name, { ...args })).isError).toBe(true);
      }
      expect(await dashboardCount(ctx.organization.id)).toBe(0);
      expect(await searchCount(ctx.organization.id)).toBe(0);
    });
  });

  describe('add_dashboard_panel', () => {
    it('appends a panel and audits it, also one that names no project with full reach', async () => {
      const ctx = await createTestContext();
      const h = await personal(ctx);
      const created = await call(h, 'create_dashboard', { projectId: ctx.project.id, name: 'Ops' });
      const id = created.data.dashboard.id as string;

      const res = await call(h, 'add_dashboard_panel', { dashboardId: id, config: timeSeries(null), layout: { w: 6 } });
      expect(res.isError).toBe(false);
      expect(res.data.panel.config.type).toBe('time_series');
      expect(res.data.panel.layout.w).toBe(6);
      expect(res.data.dashboard.panels).toHaveLength(1);
      expect(await panelsOf(id)).toHaveLength(1);

      const withProject = await call(h, 'add_dashboard_panel', { dashboardId: id, config: timeSeries(ctx.project.id) });
      expect(withProject.isError).toBe(false);
      expect(await panelsOf(id)).toHaveLength(2);

      const audit = await db.selectFrom('audit_log').selectAll().where('action', '=', 'dashboard.updated').orderBy('time', 'asc').execute();
      expect(audit).toHaveLength(2);
      expect(audit[0].metadata).toMatchObject({ via: 'mcp', addedPanelType: 'time_series' });
    });

    it('refuses a panel pointing at an unreachable project, single or in a metrics query', async () => {
      const { a, c, partial } = await partialReach();
      const created = await call(partial, 'create_dashboard', { projectId: a.id, name: 'Ops' });
      const id = created.data.dashboard.id as string;
      for (const config of [timeSeries(c.id), metricsPanel([c.id]), metricsPanel([a.id, c.id])]) {
        const res = await call(partial, 'add_dashboard_panel', { dashboardId: id, config });
        expect(res.isError).toBe(true);
        expect(res.text).toContain('not found or not accessible');
      }
      expect(await panelsOf(id)).toHaveLength(0);
    });

    it('needs full reach for a panel that names no project, also on a project dashboard', async () => {
      const { a, partial } = await partialReach();
      const created = await call(partial, 'create_dashboard', { projectId: a.id, name: 'Ops' });
      const id = created.data.dashboard.id as string;
      for (const config of [timeSeries(null), metricsPanel(null), metricsPanel([])]) {
        const res = await call(partial, 'add_dashboard_panel', { dashboardId: id, config });
        expect(res.isError).toBe(true);
        expect(res.text).toContain('reaches every project');
      }
      const onCreate = await call(partial, 'create_dashboard', {
        projectId: a.id,
        name: 'Bad',
        panels: [{ config: timeSeries(null) }],
      });
      expect(onCreate.isError).toBe(true);
      expect(await panelsOf(id)).toHaveLength(0);
    });

    it('returns the added panel through the panel view', async () => {
      const ctx = await createTestContext();
      const h = await personal(ctx);
      const created = await call(h, 'create_dashboard', { projectId: ctx.project.id, name: 'Ops' });
      const res = await call(h, 'add_dashboard_panel', { dashboardId: created.data.dashboard.id, config: timeSeries(ctx.project.id) });
      expect(res.data.panel.config.projectId).toBe(ctx.project.id);
      expect(res.data.panel.hidden).toBeUndefined();
    });

    it('answers a clear error for a stored dashboard with panels that have no layout', async () => {
      const ctx = await createTestContext();
      const h = await personal(ctx);
      const created = await call(h, 'create_dashboard', { projectId: ctx.project.id, name: 'Old' });
      const id = created.data.dashboard.id as string;
      await db
        .updateTable('custom_dashboards')
        .set({ panels: JSON.stringify([{ id: 'x1', x: 0, y: 0, w: 4, h: 3, config: timeSeries(ctx.project.id) }]) } as never)
        .where('id', '=', id)
        .execute();
      const res = await call(h, 'add_dashboard_panel', { dashboardId: id, config: timeSeries(ctx.project.id) });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('without a layout');
      expect(res.text).not.toContain('Internal error');
    });

    it('accepts a metrics panel over reachable projects', async () => {
      const { a, b, partial } = await partialReach();
      const created = await call(partial, 'create_dashboard', { projectId: a.id, name: 'Ops' });
      const res = await call(partial, 'add_dashboard_panel', { dashboardId: created.data.dashboard.id, config: metricsPanel([a.id, b.id]) });
      expect(res.isError).toBe(false);
    });

    it('refuses an organization token and an invalid config, and does not reach hidden dashboards', async () => {
      const { ctx, a, c, partial } = await partialReach();
      const created = await call(partial, 'create_dashboard', { projectId: a.id, name: 'Ops' });
      const id = created.data.dashboard.id as string;

      const org = await call(await orgToken(ctx), 'add_dashboard_panel', { dashboardId: id, config: timeSeries(null) });
      expect(org.isError).toBe(true);
      expect(org.text).toContain('personal access tokens only');

      const invalid = await call(partial, 'add_dashboard_panel', { dashboardId: id, config: { type: 'time_series' } });
      expect(invalid.isError).toBe(true);
      expect(invalid.text).toContain('Invalid panel config');

      const full = await personal(ctx);
      const hidden = await call(full, 'create_dashboard', { projectId: c.id, name: 'Hidden' });
      const res = await call(partial, 'add_dashboard_panel', { dashboardId: hidden.data.dashboard.id, config: timeSeries(null) });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('not found or not accessible');
      expect(await panelsOf(id)).toHaveLength(0);
      expect(await panelsOf(hidden.data.dashboard.id)).toHaveLength(0);
    });
  });

  describe('create_saved_search', () => {
    const state = (projectIds: string[]) => ({ q: 'level:error', projectIds });

    it('saves an organization search and audits it', async () => {
      const ctx = await createTestContext();
      const res = await call(await personal(ctx), 'create_saved_search', { name: 'Prod errors', state: state([ctx.project.id]) });
      expect(res.isError).toBe(false);
      expect(res.data.savedSearch).toMatchObject({ name: 'Prod errors', visibility: 'organization' });
      const row = await db.selectFrom('saved_searches').selectAll().executeTakeFirstOrThrow();
      expect(row.created_by).toBe(ctx.user.id);
      const audit = await db.selectFrom('audit_log').selectAll().where('action', '=', 'search.created').executeTakeFirst();
      expect(audit?.resource_id).toBe(row.id);
      expect(audit?.metadata).toMatchObject({ via: 'mcp', name: 'Prod errors', visibility: 'organization' });

      const list = await call(await personal(ctx), 'list_saved_searches');
      expect(list.data.savedSearches.map((s: { id: string }) => s.id)).toContain(row.id);
    });

    it('refuses a search with an unreachable project and no reach for all projects', async () => {
      const { ctx, a, c, partial } = await partialReach();
      const hidden = await call(partial, 'create_saved_search', { name: 'x', state: state([a.id, c.id]) });
      expect(hidden.isError).toBe(true);
      expect(hidden.text).toContain('not found or not accessible');
      const all = await call(partial, 'create_saved_search', { name: 'x', state: state([]) });
      expect(all.isError).toBe(true);
      expect(all.text).toContain('every project of the organization');
      const ok = await call(partial, 'create_saved_search', { name: 'x', state: state([a.id]) });
      expect(ok.isError).toBe(false);
      expect(await searchCount(ctx.organization.id)).toBe(1);
    });

    it('refuses a project of another organization', async () => {
      const ctx = await createTestContext();
      const other = await createTestContext();
      const res = await call(await personal(ctx), 'create_saved_search', { name: 'x', state: state([other.project.id]) });
      expect(res.isError).toBe(true);
      expect(await searchCount(ctx.organization.id)).toBe(0);
    });

    it('gives an organization token the personal-token message', async () => {
      const ctx = await createTestContext();
      const res = await call(await orgToken(ctx), 'create_saved_search', { name: 'x', state: state([ctx.project.id]) });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('personal access tokens only');
      expect(await searchCount(ctx.organization.id)).toBe(0);
    });

    it('refuses a query that does not parse', async () => {
      const ctx = await createTestContext();
      const res = await call(await personal(ctx), 'create_saved_search', { name: 'x', state: { q: 'level:"unterminated', projectIds: [ctx.project.id] } });
      expect(res.isError).toBe(true);
      expect(await searchCount(ctx.organization.id)).toBe(0);
    });

    it('refuses at saved_searches.max_per_org', async () => {
      const ctx = await createTestContext();
      await db
        .insertInto('organization_entitlements')
        .values({ organization_id: ctx.organization.id, capability: 'saved_searches.max_per_org', enabled: null, limit_value: 1 })
        .execute();
      capabilities.invalidate(ctx.organization.id);
      const h = await personal(ctx);
      expect((await call(h, 'create_saved_search', { name: 'one', state: state([ctx.project.id]) })).isError).toBe(false);
      expect((await call(h, 'create_saved_search', { name: 'two', state: state([ctx.project.id]) })).isError).toBe(true);
      expect(await searchCount(ctx.organization.id)).toBe(1);
    });
  });
});
