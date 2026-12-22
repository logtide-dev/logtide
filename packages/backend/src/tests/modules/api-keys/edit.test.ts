import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { apiKeysService } from '../../../modules/api-keys/service.js';
import { truncateAllTables, createTestContext, createOrgMemberWithSession } from '../../helpers/index.js';

describe('editing an API key', () => {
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
    const key = await apiKeysService.createApiKey({
      projectId: ctx.project.id,
      name: 'ci',
      type: 'write',
      allowedOrigins: ['https://app.example.com'],
    });
    const url = `/api/v1/projects/${ctx.project.id}/api-keys/${key.id}`;
    const row = () => db.selectFrom('api_keys').selectAll().where('id', '=', key.id).executeTakeFirstOrThrow();
    return { ctx, admin, key, url, row };
  }

  it('renames and changes the allowed origins without returning the key, and records it', async () => {
    const { admin, key, url, row, ctx } = await setup();
    const before = await row();

    const res = await app.inject({
      method: 'PATCH',
      url,
      headers: admin.headers,
      payload: { name: '  ci runner  ', allowedOrigins: ['203.0.113.0/24'] },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(key.apiKey);
    expect(res.body).not.toContain(before.key_hash);
    const after = await row();
    expect(after.name).toBe('ci runner');
    expect(after.allowed_origins).toEqual(['203.0.113.0/24']);
    expect(after.key_hash).toBe(before.key_hash);
    expect(after.type).toBe('write');
    const audit = await db.selectFrom('audit_log').selectAll().where('resource_id', '=', key.id).execute();
    expect(audit.map((a) => a.action)).toContain('apikey.updated');
    expect(audit.every((a) => a.organization_id === ctx.organization.id)).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(key.apiKey);
  });

  it('refuses a type change and any other field, changing nothing', async () => {
    const { admin, url, row } = await setup();
    for (const payload of [{ type: 'full' }, { name: 'x', type: 'full' }, { name: 'x', revoked: false }, {}]) {
      const res = await app.inject({ method: 'PATCH', url, headers: admin.headers, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const after = await row();
    expect(after.name).toBe('ci');
    expect(after.type).toBe('write');
  });

  it('refuses an invalid range, and stores an empty list as no restriction', async () => {
    const { admin, url, row } = await setup();
    const bad = await app.inject({ method: 'PATCH', url, headers: admin.headers, payload: { allowedOrigins: ['10.0.0.0/99'] } });
    expect(bad.statusCode).toBe(400);
    const cleared = await app.inject({ method: 'PATCH', url, headers: admin.headers, payload: { allowedOrigins: [] } });
    expect(cleared.statusCode).toBe(200);
    expect((await row()).allowed_origins).toBeNull();
  });

  it('applies new origins to the very next request, cached key included', async () => {
    const { admin, key, url } = await setup();
    expect((await apiKeysService.verifyApiKey(key.apiKey))?.allowedOrigins).toEqual(['https://app.example.com']);
    await app.inject({ method: 'PATCH', url, headers: admin.headers, payload: { allowedOrigins: ['https://other.example.com'] } });
    expect((await apiKeysService.verifyApiKey(key.apiKey))?.allowedOrigins).toEqual(['https://other.example.com']);
  });

  it('is for owners and admins of the organization of the key', async () => {
    const { url, row, ctx } = await setup();
    const member = await createOrgMemberWithSession(ctx.organization.id, 'member');
    expect((await app.inject({ method: 'PATCH', url, headers: member.headers, payload: { name: 'x' } })).statusCode).toBe(403);

    const other = await createTestContext();
    const stranger = await createOrgMemberWithSession(other.organization.id, 'admin');
    expect((await app.inject({ method: 'PATCH', url, headers: stranger.headers, payload: { name: 'x' } })).statusCode).toBe(404);
    // Their own project in the path, our key id.
    const crossed = `/api/v1/projects/${other.project.id}/api-keys/${url.split('/').pop()}`;
    expect((await app.inject({ method: 'PATCH', url: crossed, headers: stranger.headers, payload: { name: 'x' } })).statusCode).toBe(404);
    expect((await row()).name).toBe('ci');
  });

  it('refuses a write on a key changed since it was opened, and says what it is now', async () => {
    const { admin, url, row } = await setup();
    const opened = { name: 'ci', allowedOrigins: null };

    const res = await app.inject({ method: 'PATCH', url, headers: admin.headers, payload: { name: 'renamed', expected: opened } });

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('https://app.example.com');
    expect((await row()).name).toBe('ci');
    const fresh = await app.inject({
      method: 'PATCH',
      url,
      headers: admin.headers,
      payload: { name: 'renamed', expected: { name: 'ci', allowedOrigins: ['https://app.example.com'] } },
    });
    expect(fresh.statusCode).toBe(200);
    // A rename leaves the restriction alone.
    expect((await row()).allowed_origins).toEqual(['https://app.example.com']);
  });

  it('records the origins the key had before', async () => {
    const { admin, url, key } = await setup();
    await app.inject({ method: 'PATCH', url, headers: admin.headers, payload: { allowedOrigins: [] } });
    const audit = await db.selectFrom('audit_log').select('metadata').where('resource_id', '=', key.id).executeTakeFirstOrThrow();
    expect(audit.metadata).toMatchObject({ allowedOrigins: [], previous: { allowedOrigins: ['https://app.example.com'] } });
  });
});
