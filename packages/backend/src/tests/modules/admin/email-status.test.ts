import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import crypto from 'crypto';

const smtp = vi.hoisted(() => ({ sendMail: vi.fn(), createTransport: vi.fn() }));
vi.mock('nodemailer', () => ({ default: { createTransport: smtp.createTransport } }));

import { db } from '../../../database/index.js';
import { config } from '../../../config/index.js';
import { adminRoutes } from '../../../modules/admin/routes.js';
import { resetEmailStatusThrottle, instrumentTransport } from '../../../lib/email-status.js';
import { createTestUser } from '../../helpers/factories.js';

describe('instance email status', () => {
  let app: FastifyInstance;
  let adminToken: string;
  let userToken: string;
  let adminEmail: string;
  const saved = { host: config.SMTP_HOST, user: config.SMTP_USER, pass: config.SMTP_PASS };
  const limits: Record<string, unknown> = {};

  async function login(isAdmin: boolean) {
    const user = await createTestUser({ email: `${crypto.randomUUID()}@test.com` });
    await db.updateTable('users').set({ is_admin: isAdmin }).where('id', '=', user.id).execute();
    const token = crypto.randomBytes(32).toString('hex');
    await db
      .insertInto('sessions')
      .values({ user_id: user.id, token, expires_at: new Date(Date.now() + 86_400_000) })
      .execute();
    return { token, email: user.email };
  }

  const call = (method: 'GET' | 'POST', url: string, token = adminToken) =>
    app.inject({ method, url: `/api/v1/admin/email${url}`, headers: { authorization: `Bearer ${token}` } });

  beforeAll(async () => {
    app = Fastify();
    app.addHook('onRoute', (route) => {
      limits[`${route.method} ${route.url}`] = (route.config as { rateLimit?: unknown } | undefined)?.rateLimit;
    });
    await app.register(adminRoutes, { prefix: '/api/v1/admin' });
    await app.ready();
  });
  afterAll(async () => {
    Object.assign(config, { SMTP_HOST: saved.host, SMTP_USER: saved.user, SMTP_PASS: saved.pass });
    await app.close();
  });

  beforeEach(async () => {
    await db.deleteFrom('system_settings').where('key', '=', 'email.delivery_status').execute();
    resetEmailStatusThrottle();
    Object.assign(config, { SMTP_HOST: 'smtp.test', SMTP_USER: 'mailer-user', SMTP_PASS: 'smtp-p4ssword' });
    smtp.sendMail.mockReset().mockResolvedValue({});
    smtp.createTransport.mockReset().mockImplementation(() => ({ sendMail: smtp.sendMail }));
    const admin = await login(true);
    adminToken = admin.token;
    adminEmail = admin.email;
    userToken = (await login(false)).token;
  });

  it('is for instance admins only and the test is rate limited', async () => {
    expect((await call('GET', '/status', userToken)).statusCode).toBe(403);
    expect((await call('POST', '/test', userToken)).statusCode).toBe(403);
    expect(smtp.sendMail).not.toHaveBeenCalled();
    expect(limits['POST /api/v1/admin/email/test']).toEqual({ max: 5, timeWindow: '1 minute' });
  });

  it('sends the test email to the caller and records the success', async () => {
    const res = await call('POST', '/test');

    expect(res.statusCode).toBe(200);
    expect(smtp.sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: adminEmail }));
    const status = (await call('GET', '/status')).json();
    expect(status).toMatchObject({ configured: true, host: 'smtp.test', lastFailureAt: null });
    expect(status.lastSuccessAt).toBeTruthy();
    expect(JSON.stringify(status)).not.toContain('smtp-p4ssword');
  });

  it('records a failure of any send without the password or addresses', async () => {
    const transport = instrumentTransport({
      sendMail: vi.fn().mockRejectedValue(new Error('535 bad smtp-p4ssword for someone@corp.example')),
    });
    await expect(transport.sendMail({})).rejects.toThrow('535');

    await vi.waitFor(async () => {
      const status = (await call('GET', '/status')).json();
      expect(status.lastError).toBe('535 bad *** for <address>');
      expect(status.lastFailureAt).toBeTruthy();
    });
  });

  it('answers with the scrubbed error when the test fails', async () => {
    smtp.sendMail.mockRejectedValue(new Error('auth failed smtp-p4ssword'));

    const res = await call('POST', '/test');

    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe('auth failed ***');
  });

  it('says so when SMTP is not configured', async () => {
    Object.assign(config, { SMTP_HOST: undefined });

    expect((await call('GET', '/status')).json().configured).toBe(false);
    expect((await call('POST', '/test')).statusCode).toBe(409);
  });
});
