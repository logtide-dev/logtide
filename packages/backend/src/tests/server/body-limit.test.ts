import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../server.js';
import { createTestContext, createTestSession } from '../helpers/index.js';

const MB = 1024 * 1024;

describe('how large a body may be', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await build();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('is 1 MB for an ordinary JSON route', async () => {
    const login = (size: number) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'a@example.com', password: 'x', padding: 'x'.repeat(size) },
      });
    expect((await login(MB - 1024)).statusCode).not.toBe(413);
    expect((await login(MB + 1)).statusCode).toBe(413);
  });

  it('is more for a log sent on its own', async () => {
    const { apiKey } = await createTestContext();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/ingest/single',
      headers: { 'x-api-key': apiKey.plainKey },
      payload: { time: new Date().toISOString(), service: 's', level: 'info', message: 'x'.repeat(2 * MB) },
    });
    expect(res.statusCode).not.toBe(413);
  });

  it('is more for a dashboard, up to 4 MB', async () => {
    const { user, organization } = await createTestContext();
    const { token } = await createTestSession(user.id);
    const send = (size: number) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/custom-dashboards/import-yaml',
        headers: { Authorization: `Bearer ${token}` },
        payload: { organizationId: organization.id, yaml: 'name: a', padding: 'x'.repeat(size) },
      });
    expect((await send(2 * MB)).statusCode).not.toBe(413);
    expect((await send(4 * MB)).statusCode).toBe(413);
  });
});
