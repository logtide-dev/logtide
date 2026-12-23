// The sign-in route with the limits on failures (real app).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { createTestUser } from '../../helpers/factories.js';

describe('sign-in after failures', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await build();
    await app.ready();
  });
  afterAll(() => app.close());

  const login = (email: string, password: string, remoteAddress: string) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/login', remoteAddress, payload: { email, password } });

  const failures = async (email: string, remoteAddress: string, times: number) => {
    const answers: Array<[number, string]> = [];
    for (let i = 0; i < times; i++) {
      const res = await login(email, 'wrong-password', remoteAddress);
      answers.push([res.statusCode, res.json().error]);
    }
    return answers;
  };

  it('answers a known and an unknown account alike, and lets the owner in from elsewhere', async () => {
    const user = await createTestUser({ password: 'right-password-123' });
    const unknown = `nobody-${Date.now()}@example.com`;

    const known = await failures(user.email, '10.9.0.1', 7);
    expect(known).toEqual(await failures(unknown, '10.9.0.2', 7));
    expect(known.map(([status]) => status)).toEqual([401, 401, 401, 401, 401, 429, 429]);

    expect((await login(user.email, 'right-password-123', '10.9.0.3')).statusCode).toBe(200);
  });

  it('counts the addresses of one IPv6 /64 as one', async () => {
    const email = `v6-${Date.now()}@example.com`;
    for (let i = 1; i <= 5; i++) await login(email, 'wrong-password', `2001:db8:7:7::${i}`);
    expect((await login(email, 'wrong-password', '2001:db8:7:7::99')).statusCode).toBe(429);
  });

  it('tells the owner once about many failures', async () => {
    const user = await createTestUser({ password: 'right-password-123' });
    for (let i = 0; i < 5; i++) await failures(user.email, `10.8.0.${i}`, 4);
    const res = await login(user.email, 'right-password-123', '10.8.1.1');
    expect(res.statusCode).toBe(200);

    const notices = await db.selectFrom('notifications').select('title').where('user_id', '=', user.id).execute();
    expect(notices).toEqual([{ title: 'Someone is trying to sign in to your account' }]);
  });
});
