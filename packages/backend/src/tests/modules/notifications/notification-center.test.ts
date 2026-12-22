import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { db } from '../../../database/index.js';
import { notificationsRoutes } from '../../../modules/notifications/routes.js';
import { notificationsService } from '../../../modules/notifications/service.js';
import { createTestContext } from '../../helpers/factories.js';

async function session(userId: string) {
  const token = crypto.randomBytes(32).toString('hex');
  await db
    .insertInto('sessions')
    .values({ user_id: userId, token, expires_at: new Date(Date.now() + 86_400_000) })
    .execute();
  return token;
}

describe('notification bell and "all notifications"', () => {
  let app: FastifyInstance;
  let mine: Awaited<ReturnType<typeof createTestContext>>;
  let other: Awaited<ReturnType<typeof createTestContext>>;
  let token: string;

  const call = (method: 'GET' | 'DELETE', url: string) =>
    app.inject({ method, url: `/api/v1/notifications${url}`, headers: { authorization: `Bearer ${token}` } });

  const notify = (ctx: typeof mine, type: 'alert' | 'system', title: string, organizationId?: string) =>
    notificationsService.createNotification({
      userId: ctx.user.id,
      type,
      title,
      message: 'm',
      organizationId: organizationId ?? ctx.organization.id,
    });

  beforeAll(async () => {
    app = Fastify();
    await app.register(notificationsRoutes, { prefix: '/api/v1/notifications' });
    await app.ready();
  });
  afterAll(async () => app.close());

  beforeEach(async () => {
    await db.deleteFrom('notifications').execute();
    mine = await createTestContext();
    other = await createTestContext();
    token = await session(mine.user.id);
  });

  it('summarises only the caller: unread count and newest unread', async () => {
    await notify(mine, 'alert', 'first');
    const second = await notify(mine, 'system', 'second');
    await notify(other, 'alert', 'not mine');

    const res = await call('GET', '/summary');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ unreadCount: 2, latestUnreadId: second.id });
  });

  it('caps the unread count of the summary at 100', async () => {
    await db
      .insertInto('notifications')
      .values(Array.from({ length: 105 }, (_, i) => ({ user_id: mine.user.id, type: 'alert', title: `n${i}`, message: 'm' })))
      .execute();

    expect((await call('GET', '/summary')).json().unreadCount).toBe(100);
  });

  it('filters the list and its total by organization and type', async () => {
    await notify(mine, 'alert', 'a');
    await notify(mine, 'system', 'b');
    await notify(mine, 'alert', 'elsewhere', other.organization.id);
    await notify(other, 'alert', 'not mine');

    const res = await call('GET', `?organizationId=${mine.organization.id}&type=alert`);

    expect(res.json().total).toBe(1);
    expect(res.json().notifications.map((n: { title: string }) => n.title)).toEqual(['a']);
    expect(res.json().unreadCount).toBe(3);
  });

  it('refuses an unknown type or a malformed organization', async () => {
    expect((await call('GET', '?type=nope')).statusCode).toBe(400);
    expect((await call('GET', '?organizationId=1')).statusCode).toBe(400);
    expect((await call('DELETE', '/all?type=nope')).statusCode).toBe(400);
  });

  it('deletes only what matches the filters, and never another user', async () => {
    await notify(mine, 'alert', 'a');
    await notify(mine, 'system', 'b');
    await notify(other, 'alert', 'theirs', mine.organization.id);

    const res = await call('DELETE', `/all?type=alert&organizationId=${mine.organization.id}`);

    expect(res.statusCode).toBe(204);
    const left = await db.selectFrom('notifications').select('title').orderBy('title').execute();
    expect(left.map((n) => n.title)).toEqual(['b', 'theirs']);
  });
});
