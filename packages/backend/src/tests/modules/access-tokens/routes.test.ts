import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import { accessTokensRoutes } from '../../../modules/access-tokens/routes.js';
import { contextPlugin } from '../../../context/index.js';
import { createTestContext, createTestOrganization, createTestProject, createTestUser } from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';

const BASE = '/api/v1/access-tokens';
const future = () => new Date(Date.now() + 24 * 3600 * 1000).toISOString();
const NIL_ID = '00000000-0000-4000-8000-000000000000';

describe('access token management routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await app.register(contextPlugin);
    await app.register(accessTokensRoutes, { prefix: BASE });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  async function setup() {
    const ctx = await createTestContext();
    const session = await createTestSession(ctx.user.id);
    return { ctx, headers: { Authorization: `Bearer ${session.token}` } };
  }

  async function addMember(orgId: string, role: 'member' | 'admin') {
    const user = await createTestUser({ email: `m-${Date.now()}-${Math.random()}@example.com` });
    await db.insertInto('organization_members').values({ user_id: user.id, organization_id: orgId, role }).execute();
    const session = await createTestSession(user.id);
    return { user, headers: { Authorization: `Bearer ${session.token}` } };
  }

  const body = (over: Record<string, unknown> = {}) => ({
    name: 'My token',
    scopes: ['logs'],
    allProjects: true,
    projectIds: [],
    expiresAt: null,
    ...over,
  });

  describe('personal tokens', () => {
    it('creates, lists and revokes, never returning the secret after create', async () => {
      const { headers } = await setup();

      const created = await app.inject({ method: 'POST', url: BASE, headers, payload: body() });
      expect(created.statusCode).toBe(201);
      const { token, record } = created.json();
      expect(token).toMatch(/^lta_[0-9a-f]{64}$/);
      expect(record.ownerType).toBe('user');
      expect(record.organizationId).toBeNull();

      const list = await app.inject({ method: 'GET', url: BASE, headers });
      expect(list.statusCode).toBe(200);
      expect(list.json().tokens.map((t: { id: string }) => t.id)).toContain(record.id);
      expect(list.body).not.toContain(token);
      expect(list.body).not.toContain('token_hash');

      const del = await app.inject({ method: 'DELETE', url: `${BASE}/${record.id}`, headers });
      expect(del.statusCode).toBe(204);

      const after = await app.inject({ method: 'GET', url: BASE, headers });
      expect(after.json().tokens).toHaveLength(0);
    });

    it('returns 401 without a session', async () => {
      const res = await app.inject({ method: 'GET', url: BASE });
      expect(res.statusCode).toBe(401);
    });

    it('rejects a past expiresAt with 400', async () => {
      const { headers } = await setup();
      const res = await app.inject({
        method: 'POST',
        url: BASE,
        headers,
        payload: body({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
      });
      expect(res.statusCode).toBe(400);
    });

    it('DELETE of another user personal token is 404 and leaves it active', async () => {
      const a = await setup();
      const b = await setup();
      const { record } = (await app.inject({ method: 'POST', url: BASE, headers: a.headers, payload: body() })).json();

      const res = await app.inject({ method: 'DELETE', url: `${BASE}/${record.id}`, headers: b.headers });
      expect(res.statusCode).toBe(404);
      const list = await app.inject({ method: 'GET', url: BASE, headers: a.headers });
      expect(list.json().tokens).toHaveLength(1);
    });

    it('accepts projects the user is a member of', async () => {
      const { ctx, headers } = await setup();
      const res = await app.inject({
        method: 'POST',
        url: BASE,
        headers,
        payload: body({ allProjects: false, projectIds: [ctx.project.id] }),
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().record.projects.map((p: { id: string }) => p.id)).toEqual([ctx.project.id]);
    });

    it('rejects a project of an organization the user is not in with a generic 400', async () => {
      const { headers } = await setup();
      const other = await createTestContext();
      const res = await app.inject({
        method: 'POST',
        url: BASE,
        headers,
        payload: body({ allProjects: false, projectIds: [other.project.id] }),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'Invalid project selection' });
      expect(res.body).not.toContain(other.project.id);
    });

    it('rejects an unknown project id with 400', async () => {
      const { headers } = await setup();
      const res = await app.inject({
        method: 'POST',
        url: BASE,
        headers,
        payload: body({ allProjects: false, projectIds: [NIL_ID] }),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'Invalid project selection' });
    });

    it('rejects a soft-deleted project of an organization the user is in', async () => {
      const { ctx, headers } = await setup();
      const gone = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', gone.id).execute();
      const res = await app.inject({
        method: 'POST',
        url: BASE,
        headers,
        payload: body({ allProjects: false, projectIds: [gone.id] }),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'Invalid project selection' });
    });

    it('writes audit rows with a null organization', async () => {
      const { headers } = await setup();
      const { record } = (
        await app.inject({ method: 'POST', url: BASE, headers, payload: body({ name: 'Audited' }) })
      ).json();
      await app.inject({ method: 'DELETE', url: `${BASE}/${record.id}`, headers });

      const rows = await db.selectFrom('audit_log').selectAll().where('resource_id', '=', record.id).execute();
      const created = rows.find((r) => r.action === 'accesstoken.created');
      const revoked = rows.find((r) => r.action === 'accesstoken.revoked');
      expect(created).toBeDefined();
      expect(revoked).toBeDefined();
      expect(created!.resource_type).toBe('access_token');
      expect(created!.organization_id).toBeNull();
      expect(revoked!.organization_id).toBeNull();
      expect(created!.metadata).toMatchObject({
        writeScopes: [],
        name: 'Audited',
        ownerType: 'user',
        scopes: ['logs'],
        allProjects: true,
        projectCount: 0,
      });
      expect(JSON.stringify(created!.metadata)).not.toContain('lta_');
    });
  });

  describe('write scopes', () => {
    it('stores writeScopes, returns them and audits them', async () => {
      const { headers } = await setup();
      const res = await app.inject({
        method: 'POST', url: BASE, headers,
        payload: body({ scopes: ['alerts', 'errors'], writeScopes: ['errors'] }),
      });
      expect(res.statusCode).toBe(201);
      const { record } = res.json();
      expect(record.writeScopes).toEqual(['errors']);
      const rows = await db.selectFrom('audit_log').selectAll().where('resource_id', '=', record.id).execute();
      expect(rows.find((r) => r.action === 'accesstoken.created')!.metadata).toMatchObject({ writeScopes: ['errors'] });
    });

    it('rejects writeScopes outside scopes with 400', async () => {
      const { headers } = await setup();
      const res = await app.inject({
        method: 'POST', url: BASE, headers,
        payload: body({ scopes: ['alerts'], writeScopes: ['errors'] }),
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('organization tokens', () => {
    const orgUrl = (orgId: string, suffix = '') => `${BASE}/organizations/${orgId}${suffix}`;

    it('owner creates, lists and revokes', async () => {
      const { ctx, headers } = await setup();
      const orgId = ctx.organization.id;

      const created = await app.inject({ method: 'POST', url: orgUrl(orgId), headers, payload: body() });
      expect(created.statusCode).toBe(201);
      const { token, record } = created.json();
      expect(token).toMatch(/^lta_[0-9a-f]{64}$/);
      expect(record.ownerType).toBe('organization');
      expect(record.organizationId).toBe(orgId);

      const list = await app.inject({ method: 'GET', url: orgUrl(orgId), headers });
      expect(list.statusCode).toBe(200);
      expect(list.json().tokens).toHaveLength(1);
      expect(list.body).not.toContain(token);
      expect(list.json().tokens[0].createdBy).toEqual({ id: ctx.user.id, name: ctx.user.name });
      expect(record.createdBy).toEqual({ id: ctx.user.id, name: ctx.user.name });

      const del = await app.inject({ method: 'DELETE', url: orgUrl(orgId, `/${record.id}`), headers });
      expect(del.statusCode).toBe(204);
      const again = await app.inject({ method: 'DELETE', url: orgUrl(orgId, `/${record.id}`), headers });
      expect(again.statusCode).toBe(404);
    });

    it('admin is allowed', async () => {
      const { ctx } = await setup();
      const admin = await addMember(ctx.organization.id, 'admin');
      const res = await app.inject({ method: 'GET', url: orgUrl(ctx.organization.id), headers: admin.headers });
      expect(res.statusCode).toBe(200);
    });

    it('member role gets 403 on every org route', async () => {
      const { ctx } = await setup();
      const orgId = ctx.organization.id;
      const member = await addMember(orgId, 'member');

      const results = await Promise.all([
        app.inject({ method: 'GET', url: orgUrl(orgId), headers: member.headers }),
        app.inject({ method: 'POST', url: orgUrl(orgId), headers: member.headers, payload: body() }),
        app.inject({ method: 'DELETE', url: orgUrl(orgId, `/${NIL_ID}`), headers: member.headers }),
      ]);
      for (const res of results) expect(res.statusCode).toBe(403);
    });

    it('non-member gets 404 on every org route', async () => {
      const { ctx } = await setup();
      const orgId = ctx.organization.id;
      const outsider = await setup();

      const results = await Promise.all([
        app.inject({ method: 'GET', url: orgUrl(orgId), headers: outsider.headers }),
        app.inject({ method: 'POST', url: orgUrl(orgId), headers: outsider.headers, payload: body() }),
        app.inject({ method: 'DELETE', url: orgUrl(orgId, `/${NIL_ID}`), headers: outsider.headers }),
      ]);
      for (const res of results) expect(res.statusCode).toBe(404);
    });

    it('returns 401 without a session', async () => {
      const { ctx } = await setup();
      const res = await app.inject({ method: 'GET', url: orgUrl(ctx.organization.id) });
      expect(res.statusCode).toBe(401);
    });

    it('does not revoke a token of another organization through this org path', async () => {
      const a = await setup();
      const b = await setup();
      const { record } = (
        await app.inject({
          method: 'POST',
          url: orgUrl(b.ctx.organization.id),
          headers: b.headers,
          payload: body(),
        })
      ).json();

      const res = await app.inject({
        method: 'DELETE',
        url: orgUrl(a.ctx.organization.id, `/${record.id}`),
        headers: a.headers,
      });
      expect(res.statusCode).toBe(404);
      const list = await app.inject({ method: 'GET', url: orgUrl(b.ctx.organization.id), headers: b.headers });
      expect(list.json().tokens).toHaveLength(1);
    });

    it('does not list personal tokens of the same user', async () => {
      const { ctx, headers } = await setup();
      await app.inject({ method: 'POST', url: BASE, headers, payload: body() });
      const list = await app.inject({ method: 'GET', url: orgUrl(ctx.organization.id), headers });
      expect(list.json().tokens).toHaveLength(0);
    });

    it('accepts projects of the organization', async () => {
      const { ctx, headers } = await setup();
      const res = await app.inject({
        method: 'POST',
        url: orgUrl(ctx.organization.id),
        headers,
        payload: body({ allProjects: false, projectIds: [ctx.project.id], expiresAt: future() }),
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().record.projects).toHaveLength(1);
    });

    it('rejects a project of another organization even if the caller belongs to it', async () => {
      const { ctx, headers } = await setup();
      const org2 = await createTestOrganization({ ownerId: ctx.user.id });
      const foreign = await createTestProject({ organizationId: org2.id, userId: ctx.user.id });
      const res = await app.inject({
        method: 'POST',
        url: orgUrl(ctx.organization.id),
        headers,
        payload: body({ allProjects: false, projectIds: [foreign.id] }),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'Invalid project selection' });
    });

    it('rejects a soft-deleted project of the organization', async () => {
      const { ctx, headers } = await setup();
      const gone = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', gone.id).execute();
      const res = await app.inject({
        method: 'POST',
        url: orgUrl(ctx.organization.id),
        headers,
        payload: body({ allProjects: false, projectIds: [gone.id] }),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'Invalid project selection' });
    });

    it('rejects a past expiresAt with 400', async () => {
      const { ctx, headers } = await setup();
      const res = await app.inject({
        method: 'POST',
        url: orgUrl(ctx.organization.id),
        headers,
        payload: body({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
      });
      expect(res.statusCode).toBe(400);
    });

    it('audit rows carry the organization id', async () => {
      const { ctx, headers } = await setup();
      const orgId = ctx.organization.id;
      const { record } = (await app.inject({ method: 'POST', url: orgUrl(orgId), headers, payload: body() })).json();
      await app.inject({ method: 'DELETE', url: orgUrl(orgId, `/${record.id}`), headers });

      const rows = await db.selectFrom('audit_log').selectAll().where('resource_id', '=', record.id).execute();
      const created = rows.find((r) => r.action === 'accesstoken.created');
      const revoked = rows.find((r) => r.action === 'accesstoken.revoked');
      expect(created?.organization_id).toBe(orgId);
      expect(revoked?.organization_id).toBe(orgId);
      expect(created?.metadata).toMatchObject({ ownerType: 'organization', allProjects: true, projectCount: 0 });
    });
  });
});
