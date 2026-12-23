/**
 * Extension HTTP surface against the REAL app (same builder server.ts uses,
 * full plugin stack incl. the global auth plugin). A bare Fastify app would
 * hide exactly the bugs this suite is for.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { db } from '../../database/index.js';
import { MAX_OPENINGS } from '../../utils/json-bounds.js';
import { reservoirReady } from '../../database/reservoir.js';
import { build } from '../../server.js';
import { initExtensions } from '../../extensions/runtime.js';
import { createTestSession } from '../helpers/auth.js';
import { createTestUser, createTestOrganization } from '../helpers/factories.js';
import httpFixture from '../fixtures/extensions/http-fixture.js';

const uniqueEmail = (tag: string) => `ext-${tag}-${crypto.randomUUID()}@example.com`;

describe('extension http surface', () => {
  let app: FastifyInstance;
  let plain: FastifyInstance;

  beforeAll(async () => {
    await reservoirReady;
    const extensions = await initExtensions([httpFixture], 'server');
    app = await build({ logger: false, extensions });
    await app.ready();
    plain = await build({ logger: false });
    await plain.ready();
  });

  afterAll(async () => {
    await app.close();
    await plain.close();
  });

  let ownerToken: string;
  let memberToken: string;
  let outsiderToken: string;
  let ownerId: string;
  let orgId: string;

  beforeEach(async () => {
    const owner = await createTestUser({ email: uniqueEmail('owner') });
    const member = await createTestUser({ email: uniqueEmail('member') });
    const outsider = await createTestUser({ email: uniqueEmail('outsider') });
    const org = await createTestOrganization({ ownerId: owner.id, slug: `ext-${crypto.randomUUID()}` });
    await db
      .insertInto('organization_members')
      .values({ user_id: member.id, organization_id: org.id, role: 'member' })
      .execute();
    ownerId = owner.id;
    orgId = org.id;
    ownerToken = (await createTestSession(owner.id)).token;
    memberToken = (await createTestSession(member.id)).token;
    outsiderToken = (await createTestSession(outsider.id)).token;
  });

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  describe('requireSession', () => {
    it('401 without a session', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/v1/ext/fixture/me' });
      expect(res.statusCode).toBe(401);
    });

    it('200 with the user id when the session is valid', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/ext/fixture/me',
        headers: bearer(ownerToken),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ userId: ownerId });
    });
  });

  describe('requireOrgRole', () => {
    const roleUrl = (id: string) => `/api/v1/ext/fixture/orgs/${id}/role`;

    it('owner gets 200 and request.extOrg', async () => {
      const res = await app.inject({ method: 'GET', url: roleUrl(orgId), headers: bearer(ownerToken) });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ role: 'owner', orgId });
    });

    it('member gets 403 forbidden', async () => {
      const res = await app.inject({ method: 'GET', url: roleUrl(orgId), headers: bearer(memberToken) });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: 'forbidden' });
    });

    it('non member gets 404 not_found', async () => {
      const res = await app.inject({ method: 'GET', url: roleUrl(orgId), headers: bearer(outsiderToken) });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: 'not_found' });
    });

    it('malformed orgId gets 404 not_found', async () => {
      const res = await app.inject({ method: 'GET', url: roleUrl('not-a-uuid'), headers: bearer(ownerToken) });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: 'not_found' });
    });

    it('unknown org UUID gets 404 not_found', async () => {
      const res = await app.inject({
        method: 'GET',
        url: roleUrl(crypto.randomUUID()),
        headers: bearer(ownerToken),
      });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: 'not_found' });
    });

    it('401 without a session', async () => {
      const res = await app.inject({ method: 'GET', url: roleUrl(orgId) });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('requireInstanceAdmin', () => {
    const url = '/api/v1/ext/fixture/admin-only';

    async function adminSession() {
      const admin = await createTestUser({ email: uniqueEmail('admin') });
      await db.updateTable('users').set({ is_admin: true }).where('id', '=', admin.id).execute();
      return { admin, token: (await createTestSession(admin.id)).token };
    }

    it('401 without a session', async () => {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(401);
    });

    it('403 forbidden for a non admin user', async () => {
      const res = await app.inject({ method: 'GET', url, headers: bearer(ownerToken) });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: 'forbidden' });
    });

    it('200 with extAdmin for an admin', async () => {
      const { admin, token } = await adminSession();
      const res = await app.inject({ method: 'GET', url, headers: bearer(token) });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ userId: admin.id, email: admin.email });
    });

    it('403 after is_admin is revoked on a live session', async () => {
      const { admin, token } = await adminSession();
      expect((await app.inject({ method: 'GET', url, headers: bearer(token) })).statusCode).toBe(200);
      await db.updateTable('users').set({ is_admin: false }).where('id', '=', admin.id).execute();
      const res = await app.inject({ method: 'GET', url, headers: bearer(token) });
      expect(res.statusCode).toBe(403);
    });

    it('401 or 403 for a disabled admin', async () => {
      const { admin, token } = await adminSession();
      await db.updateTable('users').set({ disabled: true }).where('id', '=', admin.id).execute();
      const res = await app.inject({ method: 'GET', url, headers: bearer(token) });
      expect([401, 403]).toContain(res.statusCode);
    });

    it('the core build without extensions has no such route', async () => {
      const { token } = await adminSession();
      const res = await plain.inject({ method: 'GET', url, headers: bearer(token) });
      expect(res.statusCode).toBe(404);
    });
  });

  describe('public route with a raw-buffer JSON parser', () => {
    it('POST without credentials reaches the handler with a Buffer body', async () => {
      const payload = JSON.stringify({ id: 'evt_1', type: 'test' });
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/ext/fixture/hook',
        headers: { 'content-type': 'application/json' },
        payload,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ isBuffer: true, raw: payload });
    });

    it('the other routes of the extension get parsed JSON, counted when large', async () => {
      const send = (payload: string) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/ext/fixture/echo',
          headers: { 'content-type': 'application/json' },
          payload,
        });
      expect((await send('{"a":1}')).json()).toEqual({ isBuffer: false, body: { a: 1 } });

      // Only the counting parser refuses this: more objects and arrays than one body may hold.
      const tooMany = await send(`[${'{},'.repeat(MAX_OPENINGS)}{}]`);
      expect(tooMany.statusCode).toBe(413);
    });

    it('core JSON routes still parse bodies', async () => {
      const wrong = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: uniqueEmail('nobody'), password: 'wrong-password' },
      });
      // A Buffer body would fail schema validation with 400.
      expect(wrong.statusCode).toBe(401);

      const email = uniqueEmail('login');
      await createTestUser({ email, password: 'password123' });
      const ok = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email, password: 'password123' },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().user.email).toBe(email);
    });
  });

  describe('public config', () => {
    it('exposes extensions in /api/v1/auth/config', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/v1/auth/config' });
      expect(res.statusCode).toBe(200);
      expect(res.json().extensions).toEqual({ fixture: { enabled: true } });
    });

    it('has no extensions key when built without extensions', async () => {
      const res = await plain.inject({ method: 'GET', url: '/api/v1/auth/config' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).not.toHaveProperty('extensions');
    });
  });
});
