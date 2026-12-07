import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { capabilities } from '../../../capabilities/index.js';
import {
  truncateAllTables,
  createTestContext,
  createTestSession,
  createTestUser,
} from '../../helpers/index.js';

/**
 * One enforcement case per area on the real application (build()), so the
 * real auth plugin, hooks and global error handler sit in front of the routes.
 */
describe('plan limiters on the real application', () => {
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

  async function setEntitlement(
    orgId: string,
    capability: string,
    value: { limit?: number; enabled?: boolean }
  ) {
    await db
      .insertInto('organization_entitlements')
      .values({
        organization_id: orgId,
        capability,
        enabled: value.enabled ?? null,
        limit_value: value.limit ?? null,
      })
      .execute();
    capabilities.invalidate(orgId);
  }

  it('refuses a monitor create at monitors.max', async () => {
    const ctx = await createTestContext();
    const { token } = await createTestSession(ctx.user.id);
    await setEntitlement(ctx.organization.id, 'monitors.max', { limit: 1 });
    await db
      .insertInto('monitors')
      .values({
        organization_id: ctx.organization.id,
        project_id: ctx.project.id,
        name: 'Existing',
        type: 'heartbeat',
        interval_seconds: 60,
        enabled: true,
      })
      .execute();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/monitors',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        organizationId: ctx.organization.id,
        projectId: ctx.project.id,
        name: 'Second',
        type: 'heartbeat',
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('capability.monitors.max.limit_reached');
  });

  it('refuses a source map upload at sourcemaps.max through the API key', async () => {
    const ctx = await createTestContext();
    await setEntitlement(ctx.organization.id, 'sourcemaps.max', { limit: 1 });
    await db
      .insertInto('sourcemaps')
      .values({
        project_id: ctx.project.id,
        organization_id: ctx.organization.id,
        release: '1.0.0',
        file_name: 'app.js.map',
        file_size: 1,
        storage_path: `${ctx.project.id}/1.0.0/app.js.map`,
      })
      .execute();

    const boundary = 'b' + crypto.randomBytes(6).toString('hex');
    const CRLF = '\r\n';
    const field = (k: string, v: string) =>
      `--${boundary}${CRLF}Content-Disposition: form-data; name="${k}"${CRLF}${CRLF}${v}${CRLF}`;
    const payload = Buffer.from(
      field('release', '1.0.0') +
        field('fileName', 'other.js.map') +
        `--${boundary}${CRLF}Content-Disposition: form-data; name="file"; filename="other.js.map"${CRLF}` +
        `Content-Type: application/octet-stream${CRLF}${CRLF}{"version":3}${CRLF}--${boundary}--${CRLF}`
    );
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/sourcemaps',
      headers: {
        'x-api-key': ctx.apiKey.plainKey,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('capability.sourcemaps.max.limit_reached');
  });

  it('refuses an invitation at members.max', async () => {
    const ctx = await createTestContext();
    const { token } = await createTestSession(ctx.user.id);
    await setEntitlement(ctx.organization.id, 'members.max', { limit: 1 });
    const target = await createTestUser({ email: `t-${crypto.randomBytes(5).toString('hex')}@example.com` });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/invitations/${ctx.organization.id}/invite`,
      headers: { authorization: `Bearer ${token}` },
      payload: { email: target.email, role: 'member' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('capability.members.max.limit_reached');
  });

  it('refuses the error groups list when errors.enabled is off', async () => {
    const ctx = await createTestContext();
    const { token } = await createTestSession(ctx.user.id);
    await setEntitlement(ctx.organization.id, 'errors.enabled', { enabled: false });

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/error-groups?organizationId=${ctx.organization.id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('capability.errors.enabled.denied');
  });
});
