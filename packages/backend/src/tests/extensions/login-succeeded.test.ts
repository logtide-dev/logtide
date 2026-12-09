/**
 * api.auth.onLoginSucceeded against the REAL app (same builder server.ts uses).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { db } from '../../database/index.js';
import { reservoirReady } from '../../database/reservoir.js';
import { build } from '../../server.js';
import { initExtensions } from '../../extensions/runtime.js';
import { resetLoginListeners } from '../../extensions/login-listeners.js';
import type { ExtensionApi, LoginSucceededEvent } from '../../extensions/types.js';
import { providerRegistry } from '../../modules/auth/providers/registry.js';
import { authenticationService } from '../../modules/auth/authentication-service.js';
import { context } from '@logtide/shared/context';
import { createTestSession } from '../helpers/auth.js';
import { createTestUser, STRONG_TEST_PASSWORD } from '../helpers/factories.js';

type Mode = 'normal' | 'throw' | 'reject' | 'hang';

const events: LoginSucceededEvent[] = [];
const second: LoginSucceededEvent[] = [];
const seenContexts: Array<ReturnType<typeof context.currentOrNull>> = [];
let mode: Mode = 'normal';
let captured: ExtensionApi | undefined;

const fixture = {
  name: 'loginevt',
  apiVersion: 1,
  register(api: ExtensionApi) {
    captured = api;
    api.auth.onLoginSucceeded((event) => {
      events.push(event);
      if (mode === 'throw') throw new Error('listener exploded');
      if (mode === 'reject') return Promise.reject(new Error('listener rejected'));
      if (mode === 'hang') return new Promise<void>(() => {});
    });
    api.auth.onLoginSucceeded((event) => {
      seenContexts.push(context.currentOrNull());
      second.push(event);
    });
  },
};

const uniqueEmail = (tag: string) => `ext-evt-${tag}-${crypto.randomUUID()}@example.com`;

describe('api.auth.onLoginSucceeded', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await reservoirReady;
    const extensions = await initExtensions([fixture], 'server');
    app = await build({ logger: false, extensions });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    resetLoginListeners();
  });

  beforeEach(() => {
    events.length = 0;
    second.length = 0;
    seenContexts.length = 0;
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
  const lastLogin = async (userId: string) =>
    (await db.selectFrom('users').select('last_login').where('id', '=', userId).executeTakeFirstOrThrow()).last_login;

  it('fires once with flow login on a password login, and last_login is written', async () => {
    const email = uniqueEmail('login');
    const user = await createTestUser({ email });
    expect(await lastLogin(user.id)).toBeNull();

    const res = await login(email);
    expect(res.statusCode).toBe(200);

    await vi.waitFor(() => expect(events).toEqual([{ userId: user.id, flow: 'login' }]));
    expect(second).toEqual([{ userId: user.id, flow: 'login' }]);
    // Written before the event, so a listener reading it sees the new login.
    expect(await lastLogin(user.id)).not.toBeNull();
  });

  it('does not fire on a wrong password', async () => {
    const email = uniqueEmail('wrong');
    await createTestUser({ email });
    const res = await login(email, 'not-the-password');
    expect(res.statusCode).toBe(401);
    await new Promise((r) => setTimeout(r, 50));
    expect(events).toEqual([]);
  });

  it('fires once with flow register on registration auto-login', async () => {
    const email = uniqueEmail('register');
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password: STRONG_TEST_PASSWORD, name: 'New' },
    });
    expect(res.statusCode).toBe(201);
    const user = await db.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow();
    await vi.waitFor(() => expect(events).toEqual([{ userId: user.id, flow: 'register' }]));
    expect(await lastLogin(user.id)).not.toBeNull();
  });

  it('fires once with flow provider on an LDAP style provider login', async () => {
    const id = crypto.randomUUID();
    const config = { id, type: 'ldap', name: 'ldap-evt', slug: 'ldap-evt', enabled: true, config: {} };
    await db.insertInto('auth_providers').values(config as any).execute();
    const email = uniqueEmail('ldap');
    vi.spyOn(providerRegistry, 'getProvider').mockImplementation(
      async (slug: string) =>
        (slug === 'ldap-evt'
          ? {
              type: 'ldap',
              config,
              authenticate: async () => ({
                success: true,
                email,
                name: 'Ldap User',
                providerUserId: `uid-${crypto.randomUUID()}`,
              }),
              supportsRedirect: () => false,
            }
          : null) as any
    );
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/providers/ldap-evt/login',
      payload: { username: 'x', password: 'y' },
    });
    expect(res.statusCode).toBe(200);
    const user = await db.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow();
    await vi.waitFor(() => expect(events).toEqual([{ userId: user.id, flow: 'provider' }]));
  });

  it('fires once with flow provider on an OIDC callback', async () => {
    const id = crypto.randomUUID();
    const config = { id, type: 'oidc', name: 'oidc-evt', slug: 'oidc-evt', enabled: true, config: {} };
    await db.insertInto('auth_providers').values(config as any).execute();
    const state = `state-${crypto.randomUUID()}`;
    await db
      .insertInto('oidc_states')
      .values({ state, nonce: 'n', provider_id: id, redirect_uri: 'http://localhost/callback', code_verifier: 'v' })
      .execute();
    const email = uniqueEmail('oidc');
    vi.spyOn(providerRegistry, 'getProviderById').mockResolvedValue({
      type: 'oidc',
      config,
      handleCallback: async () => ({
        success: true,
        email,
        emailVerified: true,
        name: 'Oidc User',
        providerUserId: `sub-${crypto.randomUUID()}`,
      }),
      supportsRedirect: () => true,
    } as any);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/auth/providers/oidc-evt/callback?code=abc&state=${encodeURIComponent(state)}`,
    });
    expect(res.statusCode).toBe(302);
    const user = await db.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow();
    await vi.waitFor(() => expect(events).toEqual([{ userId: user.id, flow: 'provider' }]));
  });

  it('fires once with flow extension on sessions.create', async () => {
    const user = await createTestUser({ email: uniqueEmail('ext') });
    await captured!.sessions.create(user.id);
    await vi.waitFor(() => expect(events).toEqual([{ userId: user.id, flow: 'extension' }]));
    expect(await lastLogin(user.id)).not.toBeNull();
  });

  it('does not fire for an existing session or a refresh', async () => {
    const user = await createTestUser({ email: uniqueEmail('valid') });
    const { token } = await createTestSession(user.id);
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/organizations',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(events).toEqual([]);
  });

  it('a throwing or rejecting listener does not fail the login and the others still run', async () => {
    const email = uniqueEmail('throw');
    const user = await createTestUser({ email });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const m of ['throw', 'reject'] as const) {
      mode = m;
      events.length = 0;
      second.length = 0;
      const res = await login(email);
      expect(res.statusCode).toBe(200);
      expect(res.json().session.token).toBeTruthy();
      await vi.waitFor(() => expect(second).toEqual([{ userId: user.id, flow: 'login' }]));
    }
    await vi.waitFor(() =>
      expect(err.mock.calls.some((c) => String(c[0]).includes('[ext:loginevt]'))).toBe(true)
    );
  });

  it('a listener that never resolves does not delay the response', async () => {
    mode = 'hang';
    const email = uniqueEmail('hang');
    await createTestUser({ email });
    const started = Date.now();
    const res = await login(email);
    expect(res.statusCode).toBe(200);
    expect(Date.now() - started).toBeLessThan(2500);
    await vi.waitFor(() => expect(events).toHaveLength(1));
  });

  it('runs listeners in a fresh system context, not the login request context', async () => {
    const email = uniqueEmail('ctx');
    const user = await createTestUser({ email });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { 'x-request-id': 'req-from-login' },
      payload: { email, password: 'password123' },
    });
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(seenContexts).toHaveLength(1));
    const ctx = seenContexts[0]!;
    expect(ctx.origin).toBe('system');
    expect(ctx.actor).toEqual({ type: 'system', id: null });
    expect(ctx.actor.id).not.toBe(user.id);
    expect(ctx.organizationId).toBeNull();
    expect(ctx.projectId).toBeNull();
    expect(ctx.requestId).not.toBe('req-from-login');
    expect(ctx.systemReason).toBe('ext:loginevt:login-succeeded');
  });

  it('does not fire when a later step of the sign-in fails', async () => {
    const email = uniqueEmail('late');
    await createTestUser({ email });
    vi.spyOn(authenticationService as any, 'updateIdentityLastLogin').mockRejectedValue(new Error('late failure'));
    const res = await login(email);
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    await new Promise((r) => setTimeout(r, 50));
    expect(events).toEqual([]);
    expect(second).toEqual([]);
  });

  it('onLoginSucceeded outside register() throws', () => {
    expect(() => captured!.auth.onLoginSucceeded(() => {})).toThrow(
      '[Extensions] auth.onLoginSucceeded() must be called inside register()'
    );
  });
});
