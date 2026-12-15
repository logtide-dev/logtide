import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import {
  truncateAllTables,
  createTestUser,
  createTestOrganization,
  createTestProject,
} from '../../helpers/index.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

interface World {
  alice: { id: string };
  bob: { id: string };
  org: { id: string };
  p1: { id: string };
  p2: { id: string };
  ids: Record<string, string>;
}

describe('MCP dashboard and saved search tools', () => {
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

  async function addDashboard(w: Omit<World, 'ids'>, name: string, over: Record<string, unknown>) {
    const row = await db
      .insertInto('custom_dashboards')
      .values({
        organization_id: w.org.id,
        name,
        schema_version: 2,
        panels: JSON.stringify([
          {
            id: 'a1',
            layout: { x: 0, y: 0, w: 4, h: 3 },
            config: { type: 'log_table', title: 'P2 logs', projectId: w.p2.id, mode: 'snapshot' },
          },
          { id: 'a2', layout: { x: 4, y: 0, w: 4, h: 3 }, config: { type: 'log_table', projectId: w.p1.id, mode: 'snapshot' } },
        ]),
        ...over,
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function addSearch(
    w: Omit<World, 'ids'>,
    name: string,
    visibility: 'private' | 'organization',
    createdBy: string,
    projectIds: string[],
  ) {
    const row = await db
      .insertInto('saved_searches')
      .values({
        organization_id: w.org.id,
        created_by: createdBy,
        name,
        visibility,
        state: JSON.stringify({ q: 'level:error', projectIds }),
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function world(): Promise<World> {
    const alice = await createTestUser({ email: 'alice@example.com', name: 'Alice' });
    const bob = await createTestUser({ email: 'bob@example.com', name: 'Bob' });
    const org = await createTestOrganization({ ownerId: alice.id });
    await db
      .insertInto('organization_members')
      .values({ organization_id: org.id, user_id: bob.id, role: 'member' })
      .execute();
    const p1 = await createTestProject({ organizationId: org.id, userId: alice.id });
    const p2 = await createTestProject({ organizationId: org.id, userId: alice.id });
    const w = { alice, bob, org, p1, p2 };
    const ids: Record<string, string> = {
      orgWide: await addDashboard(w, 'Org wide', { created_by: alice.id, is_personal: false }),
      p1Shared: await addDashboard(w, 'P1 shared', { created_by: bob.id, project_id: p1.id, is_personal: false }),
      p2Shared: await addDashboard(w, 'P2 shared', { created_by: alice.id, project_id: p2.id, is_personal: false }),
      alicePersonal: await addDashboard(w, 'Alice personal', { created_by: alice.id, project_id: p1.id, is_personal: true }),
      bobPersonal: await addDashboard(w, 'Bob personal', { created_by: bob.id, project_id: p1.id, is_personal: true }),
      sOrgAll: await addSearch(w, 'Org all projects', 'organization', alice.id, []),
      sOrgP1: await addSearch(w, 'Org P1', 'organization', bob.id, [p1.id]),
      sOrgP1P2: await addSearch(w, 'Org P1 and P2', 'organization', alice.id, [p1.id, p2.id]),
      sAlicePrivate: await addSearch(w, 'Alice private', 'private', alice.id, [p1.id]),
      sBobPrivate: await addSearch(w, 'Bob private', 'private', bob.id, [p1.id]),
    };
    return { ...w, ids };
  }

  async function orgToken(w: World, projectIds: string[]) {
    const { token } = (await accessTokensService.create({
      ownerType: 'organization',
      organizationId: w.org.id,
      userId: null,
      createdBy: w.alice.id,
      name: 'o',
      scopes: ['dashboards'] as never,
      allProjects: false,
      projectIds,
      expiresAt: null,
    })) as { token: string };
    return { authorization: `Bearer ${token}` };
  }

  async function userToken(w: World, userId: string, projectIds: string[]) {
    const { token } = (await accessTokensService.create({
      ownerType: 'user',
      organizationId: null,
      userId,
      createdBy: userId,
      name: 'u',
      scopes: ['dashboards'] as never,
      allProjects: false,
      projectIds,
      expiresAt: null,
    })) as { token: string };
    return { authorization: `Bearer ${token}` };
  }

  const names = (list: { name: string }[]) => list.map((x) => x.name).sort();

  it('registers the tools only for tokens with the dashboards kind', async () => {
    const w = await world();
    const body = await rpc(await orgToken(w, [w.p1.id]), 'tools/list');
    const listed = body.result.tools.map((t: { name: string }) => t.name);
    expect(listed).toEqual(expect.arrayContaining(['list_dashboards', 'get_dashboard', 'list_saved_searches']));
    expect(listed.sort()).toEqual(['get_dashboard', 'list_dashboards', 'list_projects', 'list_saved_searches']);
  });

  it('organization token sees shared dashboards only, never personal ones', async () => {
    const w = await world();
    const h = await orgToken(w, [w.p1.id, w.p2.id]);
    const res = await call(h, 'list_dashboards', { projectId: w.p1.id });
    expect(names(res.data.dashboards)).toEqual(['Org wide', 'P1 shared']);
    const all = await call(h, 'list_dashboards', {});
    expect(names(all.data.dashboards)).toEqual(['Org wide', 'P1 shared', 'P2 shared']);
    for (const personal of [w.ids.alicePersonal, w.ids.bobPersonal]) {
      const got = await call(h, 'get_dashboard', { dashboardId: personal });
      expect(got.isError).toBe(true);
      expect(got.text).toBe('Dashboard not found or not accessible');
    }
  });

  it('hides organization-wide dashboards and other projects for partial reach', async () => {
    const w = await world();
    const h = await orgToken(w, [w.p1.id]);
    const res = await call(h, 'list_dashboards', { projectId: w.p1.id });
    expect(names(res.data.dashboards)).toEqual(['P1 shared']);
    expect((await call(h, 'list_dashboards', {})).data.dashboards.map((d: { name: string }) => d.name)).toEqual(['P1 shared']);
    expect((await call(h, 'get_dashboard', { dashboardId: w.ids.orgWide })).isError).toBe(true);
    expect((await call(h, 'get_dashboard', { dashboardId: w.ids.p2Shared })).isError).toBe(true);
    expect((await call(h, 'list_dashboards', { projectId: w.p2.id })).isError).toBe(true);
  });

  it('personal token sees its own personal dashboards and not those of others', async () => {
    const w = await world();
    const h = await userToken(w, w.alice.id, [w.p1.id, w.p2.id]);
    const res = await call(h, 'list_dashboards', {});
    expect(names(res.data.dashboards)).toEqual(['Alice personal', 'Org wide', 'P1 shared', 'P2 shared']);
    expect((await call(h, 'get_dashboard', { dashboardId: w.ids.alicePersonal })).isError).toBe(false);
    expect((await call(h, 'get_dashboard', { dashboardId: w.ids.bobPersonal })).isError).toBe(true);
  });

  it('shows the creator by display name only', async () => {
    const w = await world();
    const h = await orgToken(w, [w.p1.id]);
    const res = await call(h, 'list_dashboards', { projectId: w.p1.id });
    expect(res.data.dashboards[0].createdByName).toBe('Bob');
    const detail = await call(h, 'get_dashboard', { dashboardId: w.ids.p1Shared });
    expect(detail.data.dashboard.createdByName).toBe('Bob');
    for (const text of [res.text, detail.text]) {
      expect(text).not.toContain('bob@example.com');
      expect(text).not.toContain(w.bob.id);
      expect(text).not.toContain('createdBy"');
    }
  });

  it('get_dashboard shows reachable panels and hides panels of unreachable projects', async () => {
    const w = await world();
    const h = await orgToken(w, [w.p1.id]);
    const res = await call(h, 'get_dashboard', { dashboardId: w.ids.p1Shared });
    const d = res.data.dashboard;
    expect(d.panels).toHaveLength(2);
    expect(d.panels[0]).toEqual({ id: 'a1', type: 'log_table', title: 'P2 logs', hidden: true });
    expect(d.panels[1].config.type).toBe('log_table');
    expect(d.hiddenPanels).toBe(1);
    expect(d.variables).toEqual([]);
    expect(d.referencedProjectIds).toEqual([w.p1.id]);
    expect(res.text).not.toContain(w.p2.id);
    expect(res.text).not.toContain('"logs":');
  });

  it('get_dashboard hides panels that name no project unless the credential has full reach', async () => {
    const w = await world();
    const id = await addDashboard(w, 'Mixed', {
      created_by: w.alice.id,
      project_id: w.p1.id,
      is_personal: false,
      variables: JSON.stringify([
        { kind: 'project', name: 'proj', label: 'Project', default: w.p2.id },
      ]),
      panels: JSON.stringify([
        { id: 'n1', layout: { x: 0, y: 0, w: 4, h: 3 }, config: { type: 'log_table', projectId: null, mode: 'snapshot' } },
        {
          id: 'm1',
          layout: { x: 4, y: 0, w: 4, h: 3 },
          config: { type: 'log_table', projectId: w.p1.id, mode: 'snapshot' },
        },
      ]),
    });
    const partial = (await call(await orgToken(w, [w.p1.id]), 'get_dashboard', { dashboardId: id })).data.dashboard;
    expect(partial.panels[0]).toEqual({ id: 'n1', type: 'log_table', title: null, hidden: true });
    expect(partial.panels[1].config.projectId).toBe(w.p1.id);
    expect(partial.hiddenPanels).toBe(1);
    expect(partial.variables[0].default).toBeNull();
    const full = (await call(await orgToken(w, [w.p1.id, w.p2.id]), 'get_dashboard', { dashboardId: id })).data
      .dashboard;
    expect(full.hiddenPanels).toBe(0);
    expect(full.panels[0].config.type).toBe('log_table');
    expect(full.variables[0].default).toBe(w.p2.id);
  });

  it('saved searches: organization token sees organization searches inside its reach only', async () => {
    const w = await world();
    const partial = await call(await orgToken(w, [w.p1.id]), 'list_saved_searches', {});
    // No project ids needs full reach, P1 and P2 needs both, private ones have no owner here.
    expect(names(partial.data.savedSearches)).toEqual(['Org P1']);
    const full = await call(await orgToken(w, [w.p1.id, w.p2.id]), 'list_saved_searches', {});
    expect(names(full.data.savedSearches)).toEqual(['Org P1', 'Org P1 and P2', 'Org all projects']);
  });

  it('saved searches: personal token also sees its own private searches, with creator name only', async () => {
    const w = await world();
    const res = await call(await userToken(w, w.alice.id, [w.p1.id, w.p2.id]), 'list_saved_searches', {});
    expect(names(res.data.savedSearches)).toEqual([
      'Alice private',
      'Org P1',
      'Org P1 and P2',
      'Org all projects',
    ]);
    const orgP1 = res.data.savedSearches.find((s: { name: string }) => s.name === 'Org P1');
    expect(orgP1.createdByName).toBe('Bob');
    expect(res.text).not.toContain('bob@example.com');
    expect(res.text).not.toContain(w.bob.id);
  });

  it('hides a stored search whose projectIds is not an array instead of failing', async () => {
    const w = await world();
    for (const state of [{ q: 'x' }, { q: 'x', projectIds: 'all' }, { q: 'x', projectIds: null }]) {
      await db
        .insertInto('saved_searches')
        .values({
          organization_id: w.org.id,
          created_by: w.alice.id,
          name: 'Broken',
          visibility: 'organization',
          state: JSON.stringify(state),
        } as never)
        .execute();
    }
    const res = await call(await orgToken(w, [w.p1.id, w.p2.id]), 'list_saved_searches', {});
    expect(res.isError).toBe(false);
    expect(names(res.data.savedSearches)).toEqual(['Org P1', 'Org P1 and P2', 'Org all projects']);
  });

  it('saved search pointing at an unreachable project is hidden from a personal token too', async () => {
    const w = await world();
    const res = await call(await userToken(w, w.alice.id, [w.p1.id]), 'list_saved_searches', {});
    expect(names(res.data.savedSearches)).toEqual(['Alice private', 'Org P1']);
  });

  it('saved searches: trace views are never listed', async () => {
    const w = await world();
    for (const visibility of ['organization', 'private'] as const) {
      await db
        .insertInto('saved_searches')
        .values({
          organization_id: w.org.id,
          created_by: w.alice.id,
          name: 'Trace view ' + visibility,
          visibility,
          kind: 'traces',
          state: JSON.stringify({ services: ['checkout'] }),
        } as never)
        .execute();
    }
    const org = await call(await orgToken(w, [w.p1.id, w.p2.id]), 'list_saved_searches', {});
    expect(names(org.data.savedSearches)).toEqual(['Org P1', 'Org P1 and P2', 'Org all projects']);
    const user = await call(await userToken(w, w.alice.id, [w.p1.id, w.p2.id]), 'list_saved_searches', {});
    expect(names(user.data.savedSearches)).toEqual(['Alice private', 'Org P1', 'Org P1 and P2', 'Org all projects']);
  });
});
