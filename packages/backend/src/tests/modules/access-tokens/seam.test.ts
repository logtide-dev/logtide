import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { truncateAllTables, createTestContext } from '../../helpers/index.js';
import { createTestSession } from '../../helpers/auth.js';

const BASE = '/api/v1/access-tokens';

// The routes are registered in server.ts relative to the request context plugin:
// only the real build() shows whether audit rows carry the acting user.
describe('access token routes on the real server', () => {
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

  const payload = { name: 'Seam', scopes: ['logs'], allProjects: true, projectIds: [], expiresAt: null };

  async function auditRow(action: string, resourceId: string) {
    return db
      .selectFrom('audit_log')
      .selectAll()
      .where('action', '=', action)
      .where('resource_id', '=', resourceId)
      .executeTakeFirstOrThrow();
  }

  it('audits an organization token creation and revocation with the acting user', async () => {
    const ctx = await createTestContext();
    const session = await createTestSession(ctx.user.id);
    const headers = { Authorization: `Bearer ${session.token}` };
    const url = `${BASE}/organizations/${ctx.organization.id}`;

    const created = await app.inject({ method: 'POST', url, headers, payload });
    expect(created.statusCode).toBe(201);
    const id = created.json().record.id as string;

    const row = await auditRow('access_token.created', id);
    expect(row.organization_id).toBe(ctx.organization.id);
    expect(row.user_id).toBe(ctx.user.id);
    expect(row.actor_type).toBe('user');
    expect(row.actor_id).toBe(ctx.user.id);

    const revoked = await app.inject({ method: 'DELETE', url: `${url}/${id}`, headers });
    expect(revoked.statusCode).toBe(204);
    const revokedRow = await auditRow('access_token.revoked', id);
    expect(revokedRow.user_id).toBe(ctx.user.id);
    expect(revokedRow.actor_type).toBe('user');
  });

  it('audits a personal token creation and revocation with the acting user', async () => {
    const ctx = await createTestContext();
    const session = await createTestSession(ctx.user.id);
    const headers = { Authorization: `Bearer ${session.token}` };

    const created = await app.inject({ method: 'POST', url: BASE, headers, payload });
    expect(created.statusCode).toBe(201);
    const id = created.json().record.id as string;

    const row = await auditRow('access_token.created', id);
    expect(row.organization_id).toBeNull();
    expect(row.user_id).toBe(ctx.user.id);
    expect(row.actor_type).toBe('user');
    expect(row.actor_id).toBe(ctx.user.id);

    const revoked = await app.inject({ method: 'DELETE', url: `${BASE}/${id}`, headers });
    expect(revoked.statusCode).toBe(204);
    const revokedRow = await auditRow('access_token.revoked', id);
    expect(revokedRow.user_id).toBe(ctx.user.id);
    expect(revokedRow.actor_type).toBe('user');
  });
});
