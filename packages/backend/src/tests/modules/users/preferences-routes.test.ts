import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { db } from '../../../database/index.js';
import { usersRoutes } from '../../../modules/users/routes.js';
import { createTestUser } from '../../helpers/factories.js';

async function session(userId: string): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex');
  await db
    .insertInto('sessions')
    .values({ user_id: userId, token, expires_at: new Date(Date.now() + 3600_000) })
    .execute();
  return token;
}

describe('account preferences', () => {
  let app: FastifyInstance;
  let token: string;

  beforeAll(async () => {
    app = Fastify();
    await app.register(usersRoutes, { prefix: '/api/v1/auth' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    const user = await createTestUser({ email: `prefs-${crypto.randomUUID()}@example.com` });
    token = await session(user.id);
  });

  const get = (auth = token) =>
    app.inject({ method: 'GET', url: '/api/v1/auth/me/preferences', headers: { authorization: `Bearer ${auth}` } });
  const patch = (payload: unknown, auth = token) =>
    app.inject({
      method: 'PATCH',
      url: '/api/v1/auth/me/preferences',
      headers: { authorization: `Bearer ${auth}` },
      payload: payload as object,
    });

  it('has nothing chosen for a new account', async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ preferences: { timeZone: null, hour12: null, theme: null } });
  });

  it('keeps what is sent and leaves the rest alone', async () => {
    await patch({ timeZone: 'Asia/Kolkata' });
    const res = await patch({ hour12: true, theme: 'dark' });
    expect(res.statusCode).toBe(200);
    expect((await get()).json().preferences).toEqual({ timeZone: 'Asia/Kolkata', hour12: true, theme: 'dark' });
  });

  it('takes UTC and the browser zone', async () => {
    for (const timeZone of ['UTC', 'browser']) {
      expect((await patch({ timeZone })).json().preferences.timeZone).toBe(timeZone);
    }
  });

  it('refuses an unknown zone, an offset, an unknown theme, an unknown field and an empty body', async () => {
    for (const body of [{ timeZone: 'Mars/Olympus' }, { timeZone: '+05:00' }, { theme: 'blue' }, { name: 'x' }, {}]) {
      expect((await patch(body)).statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it('needs a session', async () => {
    expect((await get('nope')).statusCode).toBe(401);
    expect((await patch({ theme: 'dark' }, 'nope')).statusCode).toBe(401);
  });

  it('keeps the preferences of each account apart', async () => {
    await patch({ theme: 'light' });
    const other = await session((await createTestUser({ email: `other-${crypto.randomUUID()}@example.com` })).id);
    expect((await get(other)).json().preferences.theme).toBeNull();
  });
});
