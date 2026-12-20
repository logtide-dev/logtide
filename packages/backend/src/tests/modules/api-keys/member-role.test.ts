import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { truncateAllTables, createTestContext, createOrgMemberWithSession } from '../../helpers/index.js';

describe('API key and receiver writes need an owner or admin', () => {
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

  it('API keys: a member gets 403 on create and revoke, an admin succeeds', async () => {
    const ctx = await createTestContext();
    const member = await createOrgMemberWithSession(ctx.organization.id, 'member');
    const admin = await createOrgMemberWithSession(ctx.organization.id, 'admin');
    const base = `/api/v1/projects/${ctx.project.id}/api-keys`;

    // Members still list keys.
    const list = await app.inject({ method: 'GET', url: base, headers: member.headers });
    expect(list.statusCode).toBe(200);

    const refused = await app.inject({ method: 'POST', url: base, headers: member.headers, payload: { name: 'by member' } });
    expect(refused.statusCode).toBe(403);
    const keys = await db.selectFrom('api_keys').select('name').where('project_id', '=', ctx.project.id).execute();
    expect(keys.map((k) => k.name)).not.toContain('by member');

    const revokeRefused = await app.inject({ method: 'DELETE', url: `${base}/${ctx.apiKey.id}`, headers: member.headers });
    expect(revokeRefused.statusCode).toBe(403);
    const still = await db.selectFrom('api_keys').select('id').where('id', '=', ctx.apiKey.id).executeTakeFirst();
    expect(still).toBeDefined();

    const created = await app.inject({ method: 'POST', url: base, headers: admin.headers, payload: { name: 'by admin' } });
    expect(created.statusCode).toBe(201);
    const revoked = await app.inject({ method: 'DELETE', url: `${base}/${created.json().id}`, headers: admin.headers });
    expect(revoked.statusCode).toBe(204);
  });

  it('receivers: a member gets 403 on create, update and delete, an admin succeeds', async () => {
    const ctx = await createTestContext();
    const member = await createOrgMemberWithSession(ctx.organization.id, 'member');
    const admin = await createOrgMemberWithSession(ctx.organization.id, 'admin');
    const base = `/api/v1/projects/${ctx.project.id}/receivers`;

    const refused = await app.inject({
      method: 'POST',
      url: base,
      headers: member.headers,
      payload: { name: 'by member', adapterType: 'generic' },
    });
    expect(refused.statusCode).toBe(403);

    const created = await app.inject({
      method: 'POST',
      url: base,
      headers: admin.headers,
      payload: { name: 'by admin', adapterType: 'generic' },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;

    expect((await app.inject({ method: 'GET', url: base, headers: member.headers })).statusCode).toBe(200);

    const patchRefused = await app.inject({
      method: 'PATCH',
      url: `${base}/${id}`,
      headers: member.headers,
      payload: { enabled: false },
    });
    expect(patchRefused.statusCode).toBe(403);
    const deleteRefused = await app.inject({ method: 'DELETE', url: `${base}/${id}`, headers: member.headers });
    expect(deleteRefused.statusCode).toBe(403);
    const row = await db.selectFrom('receivers').select('enabled').where('id', '=', id).executeTakeFirstOrThrow();
    expect(row.enabled).toBe(true);

    const patched = await app.inject({
      method: 'PATCH',
      url: `${base}/${id}`,
      headers: admin.headers,
      payload: { enabled: false },
    });
    expect(patched.statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `${base}/${id}`, headers: admin.headers })).statusCode).toBe(204);
  });
});
