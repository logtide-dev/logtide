/**
 * api.auth.onLogin against the REAL app (same builder server.ts uses).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { sql } from 'kysely';
import { db } from '../../database/index.js';
import { reservoirReady } from '../../database/reservoir.js';
import { build } from '../../server.js';
import { initExtensions } from '../../extensions/runtime.js';
import { resetLoginGuards, runLoginGuards } from '../../extensions/login-guard.js';
import type { ExtensionApi, LoginFlow, LogtideExtension } from '../../extensions/types.js';
import { providerRegistry } from '../../modules/auth/providers/registry.js';
import { passwordResetService, hashResetToken, PASSWORD_RESET_TTL_MS } from '../../modules/users/password-reset.js';
import { createTestUser, STRONG_TEST_PASSWORD } from '../helpers/factories.js';

const IDP_URL = 'https://idp.example/start';
const DENIED = { error: 'Sign in with single sign-on to continue', code: 'sso_required' };
const DENIED_WITH_URL = { ...DENIED, redirectUrl: IDP_URL };
const RESET_ACCEPTED = { message: 'If an account exists for that address, we sent a link to reset the password.' };

type Mode = 'normal' | 'throw' | 'hang' | 'bad-url' | 'allow-all';

const calls: Array<{ email: string; flow: LoginFlow }> = [];
let mode: Mode = 'normal';
let captured: ExtensionApi | undefined;

const fixture: LogtideExtension = {
  name: 'guardfix',
  apiVersion: 1,
  register(api) {
    captured = api;
    api.auth.onLogin(async (input) => {
      calls.push({ ...input });
      if (mode === 'throw') throw new Error('guard exploded');
      if (mode === 'hang') return new Promise(() => {});
      if (mode === 'allow-all' || !input.email.endsWith('@guarded.test')) return { allow: true };
      if (mode === 'bad-url') return { allow: false, redirectUrl: 'javascript:alert(1)' };
      return { allow: false, redirectUrl: IDP_URL };
    });
  },
};

async function issueResetToken(userId: string): Promise<string> {
  const token = crypto.randomBytes(32).toString('base64url');
  await db
    .insertInto('password_reset_tokens')
    .values({
      user_id: userId,
      token_hash: hashResetToken(token),
      expires_at: sql<Date>`NOW() + (${PASSWORD_RESET_TTL_MS} * INTERVAL '1 millisecond')`,
    })
    .execute();
  return token;
}

async function sessionCount(userId?: string): Promise<number> {
  let q = db.selectFrom('sessions').select((eb) => eb.fn.countAll().as('n'));
  if (userId) q = q.where('user_id', '=', userId);
  const row = await q.executeTakeFirstOrThrow();
  return Number(row.n);
}

const userByEmail = (email: string) =>
  db.selectFrom('users').select(['id', 'password_hash']).where('email', '=', email).executeTakeFirst();

describe('login guard: without extensions', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await reservoirReady;
    resetLoginGuards();
    app = await build({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('runLoginGuards allows everything', async () => {
    expect(await runLoginGuards({ email: 'user@guarded.test', flow: 'login' })).toEqual({ allow: true });
  });

  it('login, register and reset answer as before', async () => {
    await createTestUser({ email: 'user@guarded.test' });
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'user@guarded.test', password: 'password123' },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().session.token).toBeTruthy();

    const register = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'new@guarded.test', password: STRONG_TEST_PASSWORD, name: 'New' },
    });
    expect(register.statusCode).toBe(201);

    const spy = vi.spyOn(passwordResetService, 'requestForEmail').mockResolvedValue(undefined);
    const reset = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password-reset/request',
      payload: { email: 'user@guarded.test' },
    });
    expect(reset.statusCode).toBe(202);
    expect(reset.json()).toEqual(RESET_ACCEPTED);
    await vi.waitFor(() => expect(spy).toHaveBeenCalledWith('user@guarded.test'));
  });
});

describe('login guard: with an extension', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await reservoirReady;
    const extensions = await initExtensions([fixture], 'server');
    app = await build({ logger: false, extensions });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    calls.length = 0;
    mode = 'normal';
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.deleteFrom('oidc_states').execute();
    await db.deleteFrom('user_identities').execute();
    await db.deleteFrom('auth_providers').where('slug', '!=', 'local').execute();
    await providerRegistry.invalidateCache();
  });

  const login = (email: string, password = 'password123') =>
    app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } });

  describe('POST /auth/login', () => {
    it('denies a guarded email with the right password: 401, no session, audit row', async () => {
      const user = await createTestUser({ email: 'user@guarded.test' });

      const res = await login('User@Guarded.test');

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual(DENIED_WITH_URL);
      expect(calls).toEqual([{ email: 'user@guarded.test', flow: 'login' }]);
      expect(await sessionCount(user.id)).toBe(0);

      const rows = await db
        .selectFrom('audit_log')
        .selectAll()
        .where('action', '=', 'auth.login_failed')
        .execute();
      expect(rows).toHaveLength(1);
      expect(rows[0].outcome).toBe('failure');
      expect((rows[0].metadata as Record<string, unknown>).reason).toBe('sso_required');
    });

    it('lets other domains through', async () => {
      await createTestUser({ email: 'user@other.test' });
      const res = await login('user@other.test');
      expect(res.statusCode).toBe(200);
      expect(calls).toEqual([{ email: 'user@other.test', flow: 'login' }]);
    });

    it('keeps the existing SSO_REQUIRED answer (no password) unchanged', async () => {
      await createTestUser({ email: 'nopass@other.test', password: null });
      const res = await login('nopass@other.test');
      expect(res.statusCode).toBe(401);
      expect(res.body).toBe(JSON.stringify({ error: 'Please log in using your organization SSO' }));
    });

    it('a throwing guard allows the login and logs with the extension prefix', async () => {
      mode = 'throw';
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      await createTestUser({ email: 'user@guarded.test' });
      const res = await login('user@guarded.test');
      expect(res.statusCode).toBe(200);
      expect(errSpy).toHaveBeenCalled();
      expect(errSpy.mock.calls.some((c) => String(c[0]).startsWith('[ext:guardfix]'))).toBe(true);
    });

    it('a hanging guard allows the login within 4 s', { timeout: 5000 }, async () => {
      mode = 'hang';
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      await createTestUser({ email: 'user@guarded.test' });
      const started = Date.now();
      const res = await login('user@guarded.test');
      expect(res.statusCode).toBe(200);
      expect(Date.now() - started).toBeLessThan(4000);
      expect(errSpy.mock.calls.some((c) => String(c[0]).startsWith('[ext:guardfix]'))).toBe(true);
    });

    it('drops a redirectUrl that is not an absolute http(s) URL', async () => {
      mode = 'bad-url';
      await createTestUser({ email: 'user@guarded.test' });
      const res = await login('user@guarded.test');
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual(DENIED);
    });
  });

  describe('POST /auth/register', () => {
    it('denies a guarded email without creating the user', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'New@Guarded.test', password: STRONG_TEST_PASSWORD, name: 'New' },
      });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual(DENIED_WITH_URL);
      expect(calls).toEqual([{ email: 'new@guarded.test', flow: 'register' }]);
      expect(await userByEmail('new@guarded.test')).toBeUndefined();
    });

    it('registers other domains', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'new@other.test', password: STRONG_TEST_PASSWORD, name: 'New' },
      });
      expect(res.statusCode).toBe(201);
      expect(calls).toEqual([{ email: 'new@other.test', flow: 'register' }]);
    });
  });

  describe('password reset', () => {
    it('request: same 202 and nothing sent for a guarded email', async () => {
      const spy = vi.spyOn(passwordResetService, 'requestForEmail').mockResolvedValue(undefined);
      await createTestUser({ email: 'user@guarded.test' });
      await createTestUser({ email: 'user@other.test' });

      const guarded = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/password-reset/request',
        payload: { email: 'User@Guarded.test' },
      });
      const other = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/password-reset/request',
        payload: { email: 'user@other.test' },
      });

      expect(guarded.statusCode).toBe(202);
      expect(other.statusCode).toBe(202);
      expect(guarded.body).toBe(other.body);
      expect(guarded.json()).toEqual(RESET_ACCEPTED);

      await vi.waitFor(() => expect(spy).toHaveBeenCalledWith('user@other.test'));
      await vi.waitFor(() =>
        expect(calls).toContainEqual({ email: 'user@guarded.test', flow: 'password_reset' })
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).not.toHaveBeenCalledWith('User@Guarded.test');
    });

    it('confirm: 401 for a guarded user and the token stays usable', async () => {
      const user = await createTestUser({ email: 'user@guarded.test' });
      const token = await issueResetToken(user.id);
      const before = await userByEmail('user@guarded.test');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/password-reset/confirm',
        payload: { token, password: STRONG_TEST_PASSWORD },
      });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual(DENIED_WITH_URL);
      expect(calls).toEqual([{ email: 'user@guarded.test', flow: 'password_reset' }]);

      const row = await db
        .selectFrom('password_reset_tokens')
        .select('used_at')
        .where('user_id', '=', user.id)
        .executeTakeFirstOrThrow();
      expect(row.used_at).toBeNull();
      expect((await userByEmail('user@guarded.test'))?.password_hash).toBe(before?.password_hash);

      mode = 'allow-all';
      const ok = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/password-reset/confirm',
        payload: { token, password: STRONG_TEST_PASSWORD },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ reset: true });
    });
  });

  describe('instance providers', () => {
    async function insertProvider(type: 'ldap' | 'oidc', slug: string) {
      const id = crypto.randomUUID();
      await db
        .insertInto('auth_providers')
        .values({ id, type, name: slug, slug, enabled: true, config: {} })
        .execute();
      return { id, type, name: slug, slug, enabled: true, config: {} };
    }

    it('LDAP login: 401 for a guarded email, no session, no user', async () => {
      const config = await insertProvider('ldap', 'ldap-guard');
      const authenticate = vi.fn().mockResolvedValue({
        success: true,
        email: 'Ldap@Guarded.test',
        name: 'Ldap User',
        providerUserId: 'uid=ldap,dc=guarded,dc=test',
      });
      const realGetProvider = providerRegistry.getProvider.bind(providerRegistry);
      vi.spyOn(providerRegistry, 'getProvider').mockImplementation(async (slug: string) =>
        slug === 'ldap-guard'
          ? ({ type: 'ldap', config, authenticate, supportsRedirect: () => false } as any)
          : realGetProvider(slug)
      );

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/providers/ldap-guard/login',
        payload: { username: 'ldap', password: 'secret' },
      });

      expect(authenticate).toHaveBeenCalled();
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual(DENIED_WITH_URL);
      expect(calls).toEqual([{ email: 'ldap@guarded.test', flow: 'provider' }]);
      expect(await userByEmail('ldap@guarded.test')).toBeUndefined();
      expect(await sessionCount()).toBe(0);
    });

    it('LDAP login: a linked identity of a guarded account is denied whatever email LDAP asserts', async () => {
      const config = await insertProvider('ldap', 'ldap-linked');
      const user = await createTestUser({ email: 'linked@guarded.test' });
      const subject = 'uid=linked,dc=personal,dc=test';
      await db
        .insertInto('user_identities')
        .values({ user_id: user.id, provider_id: config.id, provider_user_id: subject, metadata: {} })
        .execute();
      const authenticate = vi.fn().mockResolvedValue({
        success: true,
        email: 'linked@personal.test',
        name: 'Linked',
        providerUserId: subject,
      });
      const realGetProvider = providerRegistry.getProvider.bind(providerRegistry);
      vi.spyOn(providerRegistry, 'getProvider').mockImplementation(async (slug: string) =>
        slug === 'ldap-linked'
          ? ({ type: 'ldap', config, authenticate, supportsRedirect: () => false } as any)
          : realGetProvider(slug)
      );

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/providers/ldap-linked/login',
        payload: { username: 'linked', password: 'secret' },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual(DENIED_WITH_URL);
      expect(calls).toEqual([
        { email: 'linked@personal.test', flow: 'provider' },
        { email: 'linked@guarded.test', flow: 'provider' },
      ]);
      expect(await sessionCount()).toBe(0);
    });

    it('POST /providers/local/login stays refused, with the same answer, without asking the guards', async () => {
      await createTestUser({ email: 'user@other.test' });
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/providers/local/login',
        payload: { username: 'user@other.test', email: 'user@other.test', password: 'password123' },
      });
      expect(res.statusCode).toBe(401);
      expect(res.body).toBe(JSON.stringify({ error: 'Email and password are required' }));
      expect(calls).toEqual([]);
      expect(await sessionCount()).toBe(0);
    });

    async function oidcCallback(email: string, link?: { userId: string }) {
      const config = await insertProvider('oidc', 'oidc-guard');
      const state = `state-${crypto.randomUUID()}`;
      await db
        .insertInto('oidc_states')
        .values({
          state,
          nonce: 'nonce',
          provider_id: config.id,
          redirect_uri: 'http://localhost/callback',
          code_verifier: 'verifier',
        })
        .execute();
      const subject = `sub-${crypto.randomUUID()}`;
      if (link) {
        await db
          .insertInto('user_identities')
          .values({ user_id: link.userId, provider_id: config.id, provider_user_id: subject, metadata: {} })
          .execute();
      }
      const handleCallback = vi.fn().mockResolvedValue({
        success: true,
        email,
        emailVerified: true,
        name: 'Oidc User',
        providerUserId: subject,
      });
      vi.spyOn(providerRegistry, 'getProviderById').mockResolvedValue({
        type: 'oidc',
        config,
        handleCallback,
        supportsRedirect: () => true,
      } as any);

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/auth/providers/oidc-guard/callback?code=abc&state=${encodeURIComponent(state)}`,
      });
      expect(handleCallback).toHaveBeenCalled();
      return res;
    }

    it('OIDC callback: redirects a guarded email to the redirectUrl, no session, no user', async () => {
      const res = await oidcCallback('Oidc@Guarded.test');
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe(IDP_URL);
      expect(calls).toEqual([{ email: 'oidc@guarded.test', flow: 'provider' }]);
      expect(await userByEmail('oidc@guarded.test')).toBeUndefined();
      expect(await sessionCount()).toBe(0);
    });

    it('OIDC callback: a linked identity of a guarded account is denied whatever email the IdP asserts', async () => {
      const user = await createTestUser({ email: 'linked@guarded.test', password: null });
      const errSpy = vi.spyOn(console, 'error');
      const res = await oidcCallback('linked@personal.test', { userId: user.id });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe(IDP_URL);
      expect(calls).toEqual([
        { email: 'linked@personal.test', flow: 'provider' },
        { email: 'linked@guarded.test', flow: 'provider' },
      ]);
      expect(await sessionCount()).toBe(0);
      expect(errSpy.mock.calls.some((c) => String(c[0]).startsWith('OIDC callback error'))).toBe(false);
    });

    it('OIDC callback: a denial without redirectUrl goes to the login page and is not logged as an error', async () => {
      mode = 'bad-url';
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const res = await oidcCallback('oidc@guarded.test');
      expect(res.statusCode).toBe(302);
      expect(String(res.headers.location)).toContain(
        `/login?error=${encodeURIComponent('Sign in with single sign-on to continue')}`
      );
      expect(await sessionCount()).toBe(0);
      expect(errSpy.mock.calls.some((c) => String(c[0]).startsWith('OIDC callback error'))).toBe(false);
    });

    it('OIDC callback: other domains still sign in', async () => {
      const res = await oidcCallback('oidc@other.test');
      expect(res.statusCode).toBe(302);
      expect(String(res.headers.location)).toContain('/auth/callback?token=');
      expect(calls).toEqual([{ email: 'oidc@other.test', flow: 'provider' }]);
      expect(await sessionCount()).toBe(1);
    });
  });

  it('onLogin after register() throws with the [Extensions] prefix', () => {
    expect(() => captured!.auth.onLogin(() => ({ allow: true }))).toThrow(/^\[Extensions\]/);
  });
});

// Last: initExtensions resets the registered guards.
describe('login guard: registration rules', () => {
  afterAll(() => {
    resetLoginGuards();
  });

  it('onLogin twice from the same extension throws with the [Extensions] prefix', async () => {
    const twice: LogtideExtension = {
      name: 'guardtwice',
      apiVersion: 1,
      register(api) {
        api.auth.onLogin(() => ({ allow: true }));
        api.auth.onLogin(() => ({ allow: true }));
      },
    };
    await expect(initExtensions([twice], 'server')).rejects.toThrow(/^\[Extensions\].*onLogin/);
  });

  it('runs guards in registration order and the first denial wins', async () => {
    const make = (name: string, result: unknown): LogtideExtension => ({
      name,
      apiVersion: 1,
      register(api) {
        api.auth.onLogin(() => result as never);
      },
    });
    await initExtensions(
      [
        make('guard_a', { allow: true }),
        make('guard_b', { allow: false, redirectUrl: 'https://b.example/' }),
        make('guard_c', { allow: false, redirectUrl: 'https://c.example/' }),
      ],
      'server'
    );
    expect(await runLoginGuards({ email: 'x@y.test', flow: 'login' })).toEqual({
      allow: false,
      redirectUrl: 'https://b.example/',
    });
  });

  it('an invalid result counts as allow', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await initExtensions(
      [
        {
          name: 'guard_bad',
          apiVersion: 1,
          register(api) {
            api.auth.onLogin(() => ({ nope: 1 }) as never);
          },
        },
      ],
      'server'
    );
    expect(await runLoginGuards({ email: 'x@y.test', flow: 'login' })).toEqual({ allow: true });
    expect(errSpy.mock.calls.some((c) => String(c[0]).startsWith('[ext:guard_bad]'))).toBe(true);
    errSpy.mockRestore();
  });
});
