/**
 * api.users and api.sessions against the REAL app (same builder server.ts uses).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { db } from '../../database/index.js';
import { reservoirReady } from '../../database/reservoir.js';
import { build } from '../../server.js';
import { initExtensions } from '../../extensions/runtime.js';
import { EmailExistsError, UserNotAllowedError } from '../../extensions/types.js';
import type { ExtensionApi } from '../../extensions/types.js';
import { settingsService } from '../../modules/settings/service.js';
import { createTestSession } from '../helpers/auth.js';
import { createTestUser } from '../helpers/factories.js';

const uniqueEmail = (tag: string) => `ext-us-${tag}-${crypto.randomUUID()}@example.com`;
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('api.users and api.sessions', () => {
  let app: FastifyInstance;
  let api: ExtensionApi;

  beforeAll(async () => {
    await reservoirReady;
    let captured: ExtensionApi | undefined;
    const extensions = await initExtensions(
      [{ name: 'fixture', apiVersion: 1, register: (a) => void (captured = a) }],
      'server'
    );
    api = captured!;
    app = await build({ logger: false, extensions });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  /** The instance needs an admin: create() refuses to run without one. */
  async function makeAdmin() {
    const admin = await createTestUser({ email: uniqueEmail('admin') });
    await db.updateTable('users').set({ is_admin: true }).where('id', '=', admin.id).execute();
    return admin;
  }

  const me = (token: string) =>
    app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(token) });

  describe('users.getByEmail', () => {
    it('finds a user by trimmed, case-insensitive email and reflects the row', async () => {
      const u = await createTestUser({ email: 'mario@acme.com', password: null });
      await db.updateTable('users').set({ email_verified_at: null }).where('id', '=', u.id).execute();
      const found = await api.users.getByEmail(' Mario@ACME.com ');
      expect(found).toEqual({
        id: u.id,
        email: 'mario@acme.com',
        name: 'Test User',
        disabled: false,
        hasPassword: false,
        emailVerified: false,
        isInstanceAdmin: false,
      });
    });

    it('reflects password, admin and disabled flags', async () => {
      const u = await createTestUser({ email: uniqueEmail('flags'), disabled: true });
      await db.updateTable('users').set({ is_admin: true }).where('id', '=', u.id).execute();
      const found = await api.users.getByEmail(u.email);
      expect(found).toMatchObject({
        disabled: true,
        hasPassword: true,
        emailVerified: true,
        isInstanceAdmin: true,
      });
    });

    it('returns null for unknown or malformed emails', async () => {
      expect(await api.users.getByEmail('nobody@example.com')).toBeNull();
      expect(await api.users.getByEmail('not an email')).toBeNull();
      expect(await api.users.getByEmail('')).toBeNull();
    });
  });

  describe('users.getMany', () => {
    it('keeps first-occurrence order and skips missing or malformed ids', async () => {
      const a = await createTestUser({ email: uniqueEmail('a') });
      const b = await createTestUser({ email: uniqueEmail('b') });
      const missing = crypto.randomUUID();
      const res = await api.users.getMany([b.id, missing, 'nope', a.id, b.id]);
      expect(res.map((u) => u.id)).toEqual([b.id, a.id]);
    });

    it('throws RangeError over 500 distinct ids', async () => {
      const ids = Array.from({ length: 501 }, () => crypto.randomUUID());
      await expect(api.users.getMany(ids)).rejects.toBeInstanceOf(RangeError);
      await expect(api.users.getMany(ids.slice(0, 500))).resolves.toEqual([]);
    });
  });

  describe('users.create', () => {
    beforeEach(async () => {
      await makeAdmin();
    });

    it('creates a verified, passwordless, non admin user even with signups disabled', async () => {
      await settingsService.set('auth.signup_enabled', false);
      const user = await api.users.create({ email: 'New@Example.com', name: 'New' });
      expect(user).toMatchObject({
        email: 'new@example.com',
        name: 'New',
        hasPassword: false,
        emailVerified: true,
        isInstanceAdmin: false,
        disabled: false,
      });
      const row = await db.selectFrom('users').selectAll().where('id', '=', user.id).executeTakeFirstOrThrow();
      expect(row.password_hash).toBeNull();
    });

    it('rejects an empty, blank or too long name with a plain [Extensions] error', async () => {
      for (const name of ['', '   ', 'x'.repeat(256)]) {
        const err = await api.users.create({ email: uniqueEmail('nm'), name }).catch((e) => e);
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toMatch(/^\[Extensions\] users\.create\(\): name/);
      }
      const trimmed = await api.users.create({ email: uniqueEmail('nm2'), name: '  Ada  ' });
      expect(trimmed.name).toBe('Ada');
    });

    it('throws EmailExistsError on an existing email', async () => {
      const email = uniqueEmail('dup');
      await createTestUser({ email });
      const err = await api.users.create({ email: email.toUpperCase(), name: 'x' }).catch((e) => e);
      expect(err).toBeInstanceOf(EmailExistsError);
      expect(err.name).toBe('EmailExistsError');
    });

    it('lets exactly one of two concurrent creates win', async () => {
      const email = uniqueEmail('race');
      const results = await Promise.allSettled([
        api.users.create({ email, name: 'one' }),
        api.users.create({ email, name: 'two' }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(EmailExistsError);
      const rows = await db.selectFrom('users').select('id').where('email', '=', email).execute();
      expect(rows).toHaveLength(1);
    });

    it('throws without promoting when the instance has no admin', async () => {
      await db.updateTable('users').set({ is_admin: false }).execute();
      const email = uniqueEmail('noadmin');
      await expect(api.users.create({ email, name: 'x' })).rejects.toThrow(/\[Extensions\]/);
      const rows = await db.selectFrom('users').select('id').where('email', '=', email).execute();
      expect(rows).toHaveLength(0);
    });
  });

  async function sessionAudit(action: string, tag: string, where: 'userId' | 'sessionId') {
    const rows = await db.selectFrom('audit_log').selectAll().where('action', '=', action).execute();
    return rows.filter((r) => (r.metadata as Record<string, unknown> | null)?.[where] === tag);
  }

  describe('users.clearPassword', () => {
    it('clears the password so local login answers 401', async () => {
      const u = await createTestUser({ email: uniqueEmail('clear'), password: 'password123' });
      const login = () =>
        app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: u.email, password: 'password123' },
        });
      expect((await login()).statusCode).toBe(200);
      expect(await api.users.clearPassword(u.id)).toEqual({ cleared: true });
      expect((await login()).statusCode).toBe(401);
      expect((await api.users.getByEmail(u.email))?.hasPassword).toBe(false);
      const audit = await sessionAudit('user.password_cleared', u.id, 'userId');
      expect(audit).toHaveLength(1);
      expect(audit[0].actor_type).toBe('system');
      expect(audit[0].user_email).toBe('ext:fixture');
      expect(audit[0].metadata).toMatchObject({ extension: 'fixture' });
    });

    it('returns cleared false when there is no password', async () => {
      const u = await createTestUser({ email: uniqueEmail('nopw'), password: null });
      expect(await api.users.clearPassword(u.id)).toEqual({ cleared: false });
      expect(await sessionAudit('user.password_cleared', u.id, 'userId')).toHaveLength(0);
    });

    it('refuses instance admins and leaves the password intact', async () => {
      const admin = await makeAdmin();
      await expect(api.users.clearPassword(admin.id)).rejects.toBeInstanceOf(UserNotAllowedError);
      const row = await db
        .selectFrom('users')
        .select('password_hash')
        .where('id', '=', admin.id)
        .executeTakeFirstOrThrow();
      expect(row.password_hash).not.toBeNull();
    });
  });

  describe('sessions.create', () => {
    it('issues a 30 day token accepted by /auth/me, bumps last_login and audits', async () => {
      const u = await createTestUser({ email: uniqueEmail('sess') });
      const s = await api.sessions.create(u.id);
      expect((await me(s.token)).statusCode).toBe(200);
      const days = (s.expiresAt.getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(29.9);
      expect(days).toBeLessThan(30.1);

      const row = await db.selectFrom('users').select('last_login').where('id', '=', u.id).executeTakeFirstOrThrow();
      expect(row.last_login).not.toBeNull();

      const audit = await db
        .selectFrom('audit_log')
        .selectAll()
        .where('action', '=', 'auth.login_succeeded')
        .where('actor_id', '=', u.id)
        .execute();
      expect(audit).toHaveLength(1);
      expect(audit[0].metadata).toMatchObject({ method: 'extension', extension: 'fixture' });
    });

    it('honours ttlSeconds', async () => {
      const u = await createTestUser({ email: uniqueEmail('ttl') });
      const s = await api.sessions.create(u.id, { ttlSeconds: 86400 });
      expect(Math.abs(s.expiresAt.getTime() - (Date.now() + 86_400_000))).toBeLessThan(60_000);
    });

    it('rejects out of range ttlSeconds with RangeError', async () => {
      const u = await createTestUser({ email: uniqueEmail('ttlbad') });
      await expect(api.sessions.create(u.id, { ttlSeconds: 59 })).rejects.toBeInstanceOf(RangeError);
      await expect(api.sessions.create(u.id, { ttlSeconds: 2592001 })).rejects.toBeInstanceOf(RangeError);
    });

    it('refuses disabled and unknown users without creating a session', async () => {
      const u = await createTestUser({ email: uniqueEmail('dis'), disabled: true });
      await expect(api.sessions.create(u.id)).rejects.toBeInstanceOf(UserNotAllowedError);
      await expect(api.sessions.create(crypto.randomUUID())).rejects.toBeInstanceOf(UserNotAllowedError);
      await expect(api.sessions.create('nope')).rejects.toBeInstanceOf(UserNotAllowedError);
      const rows = await db.selectFrom('sessions').select('id').where('user_id', '=', u.id).execute();
      expect(rows).toHaveLength(0);
    });
  });

  describe('sessions.revoke and revokeAll', () => {
    it('revoke closes a session at once, even one already validated', async () => {
      const u = await createTestUser({ email: uniqueEmail('rev') });
      const s = await api.sessions.create(u.id);
      expect((await me(s.token)).statusCode).toBe(200);
      expect(await api.sessions.revoke(s.sessionId)).toEqual({ revoked: 1 });
      expect((await me(s.token)).statusCode).toBe(401);
      const audit = await sessionAudit('auth.session_revoked', s.sessionId, 'sessionId');
      expect(audit).toHaveLength(1);
      expect(audit[0].user_email).toBe('ext:fixture');
      expect(audit[0].metadata).toMatchObject({ extension: 'fixture', revoked: 1 });
    });

    it('revoke answers 0 for unknown or malformed ids', async () => {
      const unknown = crypto.randomUUID();
      expect(await api.sessions.revoke(unknown)).toEqual({ revoked: 0 });
      expect(await sessionAudit('auth.session_revoked', unknown, 'sessionId')).toHaveLength(0);
      expect(await api.sessions.revoke('nope')).toEqual({ revoked: 0 });
    });

    it('revokeAll closes every session of the user and spares others', async () => {
      const u = await createTestUser({ email: uniqueEmail('all1') });
      const other = await createTestUser({ email: uniqueEmail('all2') });
      const s1 = await api.sessions.create(u.id);
      const s2 = await api.sessions.create(u.id);
      const o = await createTestSession(other.id);
      expect((await me(s1.token)).statusCode).toBe(200);
      expect(await api.sessions.revokeAll(u.id)).toEqual({ revoked: 2 });
      expect((await me(s1.token)).statusCode).toBe(401);
      expect((await me(s2.token)).statusCode).toBe(401);
      expect((await me(o.token)).statusCode).toBe(200);
      const audit = await sessionAudit('auth.session_revoked', u.id, 'userId');
      expect(audit).toHaveLength(1);
      expect(audit[0].user_email).toBe('ext:fixture');
      expect(audit[0].metadata).toMatchObject({ extension: 'fixture', revoked: 2 });
    });

    it('revokeAll with nothing to revoke writes no audit row', async () => {
      const u = await createTestUser({ email: uniqueEmail('all0') });
      expect(await api.sessions.revokeAll(u.id)).toEqual({ revoked: 0 });
      expect(await sessionAudit('auth.session_revoked', u.id, 'userId')).toHaveLength(0);
    });
  });
});
