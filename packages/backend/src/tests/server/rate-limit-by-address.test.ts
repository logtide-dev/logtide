import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../server.js';
import { config } from '../../config/index.js';
import { createTestContext } from '../helpers/factories.js';

describe('rate limits and the credential a request claims (real app)', () => {
  const original = { login: config.AUTH_RATE_LIMIT_LOGIN, max: config.RATE_LIMIT_MAX };
  let app: FastifyInstance;

  beforeAll(async () => {
    config.AUTH_RATE_LIMIT_LOGIN = 3;
    config.RATE_LIMIT_MAX = 8;
    app = await build();
    await app.ready();
  });
  afterAll(async () => {
    config.AUTH_RATE_LIMIT_LOGIN = original.login;
    config.RATE_LIMIT_MAX = original.max;
    await app.close();
  });

  const login = (remoteAddress: string, headers: Record<string, string>) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/login', remoteAddress, headers, payload: { email: 'nobody@example.com', password: 'wrong-password' } });

  it('counts sign-in attempts by address, whatever headers they carry', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) {
      codes.push((await login('10.1.0.1', i % 2 ? { 'x-api-key': `lp_${i}` } : { authorization: `Bearer ${i}` })).statusCode);
    }
    expect(codes).toEqual([401, 401, 401, 429, 429]);
    // Somebody elsewhere signs in as before, also while forging an address.
    expect((await login('10.1.0.2', { 'x-forwarded-for': '10.1.0.1' })).statusCode).toBe(401);
  });

  it('gives every valid API key and session behind one address a counter of its own', async () => {
    const one = await createTestContext();
    const two = await createTestContext();
    const send = (apiKey: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/ingest',
        remoteAddress: '10.2.0.1',
        headers: { 'x-api-key': apiKey },
        payload: { logs: [{ service: 'api', level: 'info', message: 'ok' }] },
      });
    for (let i = 0; i < 8; i++) {
      expect((await send(one.apiKey.plainKey)).statusCode).toBe(200);
      expect((await send(two.apiKey.plainKey)).statusCode).toBe(200);
    }
    expect((await send(one.apiKey.plainKey)).statusCode).toBe(429);
  });

  it('counts unknown credentials of a public route with their address', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 10; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/providers',
        remoteAddress: '10.3.0.1',
        headers: { authorization: `Bearer unknown-${i}` },
      });
      codes.push(res.statusCode);
    }
    expect(codes).toContain(429);
  });
});
