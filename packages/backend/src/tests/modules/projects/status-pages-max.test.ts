import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { db } from '../../../database/index.js';
import { projectsRoutes } from '../../../modules/projects/routes.js';
import { contextPlugin } from '../../../context/index.js';
import { capabilities } from '../../../capabilities/index.js';
import { createTestContext } from '../../helpers/factories.js';

async function createTestSession(userId: string) {
  const token = crypto.randomBytes(32).toString('hex');
  await db
    .insertInto('sessions')
    .values({ user_id: userId, token, expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000) })
    .execute();
  return token;
}

async function insertProject(
  orgId: string,
  userId: string,
  name: string,
  deleted = false,
  visibility: 'disabled' | 'public' | 'password' | 'members_only' = 'disabled'
) {
  return db
    .insertInto('projects')
    .values({
      name,
      slug: `${name.toLowerCase().replace(/\s+/g, '-')}-${crypto.randomBytes(3).toString('hex')}`,
      organization_id: orgId,
      user_id: userId,
      deleted_at: deleted ? new Date() : null,
      status_page_visibility: visibility,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

async function setLimit(orgId: string, limit: number) {
  await db
    .insertInto('organization_entitlements')
    .values({ organization_id: orgId, capability: 'status_pages.max', enabled: null, limit_value: limit })
    .execute();
  capabilities.invalidate(orgId);
}

describe('status_pages.max enforcement', () => {
  let app: FastifyInstance;
  let orgId: string;
  let userId: string;
  let token: string;

  beforeAll(async () => {
    app = Fastify();
    await app.register(contextPlugin);
    await app.register(projectsRoutes, { prefix: '/api/v1/projects' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await db.deleteFrom('organization_entitlements').execute();
    await db.deleteFrom('api_keys').execute();
    await db.deleteFrom('sessions').execute();
    await db.deleteFrom('organization_members').execute();
    await db.deleteFrom('projects').execute();
    await db.deleteFrom('organizations').execute();
    await db.deleteFrom('users').execute();

    const ctx = await createTestContext();
    orgId = ctx.organization.id;
    userId = ctx.user.id;
    token = await createTestSession(userId);
    capabilities.invalidate(orgId);
    // createTestContext creates one project; drop it so every test controls
    // exactly which pages are on.
    await db.deleteFrom('projects').where('organization_id', '=', orgId).execute();
  });

  const put = (projectId: string, payload: Record<string, unknown>, bearer = token) =>
    app.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}`,
      headers: { Authorization: `Bearer ${bearer}` },
      payload,
    });

  const restore = (projectId: string, bearer = token) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/restore`,
      headers: { Authorization: `Bearer ${bearer}` },
    });

  it('blocks turning a status page on at the limit', async () => {
    await insertProject(orgId, userId, 'Page A', false, 'public');
    const b = await insertProject(orgId, userId, 'Page B');
    await setLimit(orgId, 1);

    const res = await put(b.id, { statusPageVisibility: 'public' });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe('capability.status_pages.max.limit_reached');

    const row = await db.selectFrom('projects').select('status_page_visibility').where('id', '=', b.id).executeTakeFirstOrThrow();
    expect(row.status_page_visibility).toBe('disabled');
  });

  it('allows changing the visibility of a page that is already on', async () => {
    const a = await insertProject(orgId, userId, 'Page A', false, 'public');
    await setLimit(orgId, 1);

    const res = await put(a.id, { statusPageVisibility: 'password', statusPagePassword: 'secret-pass' });
    expect(res.statusCode).toBe(200);
  });

  it('allows turning a page off at the limit', async () => {
    const a = await insertProject(orgId, userId, 'Page A', false, 'public');
    await setLimit(orgId, 1);

    const res = await put(a.id, { statusPageVisibility: 'disabled' });
    expect(res.statusCode).toBe(200);
  });

  it('still renames a project when the organization is over the limit', async () => {
    const a = await insertProject(orgId, userId, 'Page A', false, 'public');
    await insertProject(orgId, userId, 'Page B', false, 'public');
    await setLimit(orgId, 1);

    const res = await put(a.id, { name: 'Renamed' });
    expect(res.statusCode).toBe(200);
  });

  it('is unlimited by default', async () => {
    await insertProject(orgId, userId, 'Page A', false, 'public');
    await insertProject(orgId, userId, 'Page B', false, 'public');
    const c = await insertProject(orgId, userId, 'Page C');

    const res = await put(c.id, { statusPageVisibility: 'public' });
    expect(res.statusCode).toBe(200);
  });

  it('is isolated per organization', async () => {
    await insertProject(orgId, userId, 'Page A', false, 'public');
    await insertProject(orgId, userId, 'Page A2', false, 'public');
    await setLimit(orgId, 1);

    const ctxB = await createTestContext();
    const b = await insertProject(ctxB.organization.id, ctxB.user.id, 'B Page');
    capabilities.invalidate(ctxB.organization.id);
    const tokenB = await createTestSession(ctxB.user.id);

    const res = await put(b.id, { statusPageVisibility: 'public' }, tokenB);
    expect(res.statusCode).toBe(200);
  });

  it('ignores soft-deleted pages when counting', async () => {
    await insertProject(orgId, userId, 'Gone', true, 'public');
    const b = await insertProject(orgId, userId, 'Page B');
    await setLimit(orgId, 1);

    const res = await put(b.id, { statusPageVisibility: 'public' });
    expect(res.statusCode).toBe(200);
  });

  it('blocks restoring a deleted project whose page is on', async () => {
    await insertProject(orgId, userId, 'Page A', false, 'public');
    const gone = await insertProject(orgId, userId, 'Gone', true, 'public');
    await setLimit(orgId, 1);

    const res = await restore(gone.id);
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe('capability.status_pages.max.limit_reached');
    const row = await db.selectFrom('projects').select('deleted_at').where('id', '=', gone.id).executeTakeFirstOrThrow();
    expect(row.deleted_at).not.toBeNull();
  });

  it('restores a deleted project whose page is off', async () => {
    await insertProject(orgId, userId, 'Page A', false, 'public');
    const gone = await insertProject(orgId, userId, 'Gone', true, 'disabled');
    await setLimit(orgId, 1);

    const res = await restore(gone.id);
    expect(res.statusCode).toBe(200);
  });
});
