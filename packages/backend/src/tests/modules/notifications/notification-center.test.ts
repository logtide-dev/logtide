import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { db } from '../../../database/index.js';
import { notificationsRoutes } from '../../../modules/notifications/routes.js';
import { notificationsService } from '../../../modules/notifications/service.js';
import { OrganizationsService } from '../../../modules/organizations/service.js';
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

  const call = (method: 'GET' | 'DELETE' | 'PUT' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url: `/api/v1/notifications${url}`, headers: { authorization: `Bearer ${token}` }, payload });

  const titles = async (read: boolean) =>
    (await db.selectFrom('notifications').select('title').where('read', '=', read).orderBy('title').execute()).map((n) => n.title);

  const notify = (ctx: typeof mine, type: 'alert' | 'system', title: string, organizationId?: string) =>
    notificationsService.createNotification({
      userId: ctx.user.id,
      type,
      title,
      message: 'm',
      organizationId: organizationId ?? ctx.organization.id,
    });

  const join = (userId: string, organizationId: string) =>
    db.insertInto('organization_members').values({ user_id: userId, organization_id: organizationId, role: 'member' }).execute();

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

  it('hides what an organization sent once the person is removed, except the removal notice', async () => {
    await join(mine.user.id, other.organization.id);
    await notify(mine, 'alert', 'from there', other.organization.id);
    await notify(mine, 'alert', 'from here');
    const member = await db
      .selectFrom('organization_members')
      .select('id')
      .where('organization_id', '=', other.organization.id)
      .where('user_id', '=', mine.user.id)
      .executeTakeFirstOrThrow();

    await new OrganizationsService().removeMember(other.organization.id, member.id, other.user.id);
    // A removal from before this version carries no mark.
    await notificationsService.createNotification({
      userId: mine.user.id,
      type: 'system',
      title: 'Removed from Old Org',
      message: 'You have been removed from Old Org',
      organizationId: other.organization.id,
    });

    const list = (await call('GET', '')).json();
    const titles = list.notifications.map((n: { title: string }) => n.title);
    expect(titles).not.toContain('from there');
    expect(titles).toContain('from here');
    expect(titles).toContain(`Removed from ${other.organization.name}`);
    expect(titles).toContain('Removed from Old Org');
    expect(list.total).toBe(3);
    expect((await call('GET', '/summary')).json().unreadCount).toBe(3);
  });

  it('keeps an invitation to an organization the person is not in yet', async () => {
    await notificationsService.createNotification({
      userId: mine.user.id,
      type: 'organization_invite',
      title: 'Organization Invitation',
      message: 'join us',
      organizationId: other.organization.id,
    });

    expect((await call('GET', '')).json().total).toBe(1);
  });

  it('deletes nothing that arrived after the list was loaded', async () => {
    await notify(mine, 'alert', 'seen');
    const newest = (await call('GET', '')).json().newest;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await notify(mine, 'alert', 'arrived later');

    expect((await call('DELETE', `/all?before=${encodeURIComponent(newest)}`)).statusCode).toBe(204);

    const left = await db.selectFrom('notifications').select('title').execute();
    expect(left).toEqual([{ title: 'arrived later' }]);
  });

  it('deletes nothing when a filter is misspelled', async () => {
    await notify(mine, 'alert', 'a');

    for (const query of ['organisationId=x', `organizationID=${mine.organization.id}`, 'tpye=alert', 'before=yesterday']) {
      expect((await call('DELETE', `/all?${query}`)).statusCode).toBe(400);
    }
    expect(await db.selectFrom('notifications').select('id').execute()).toHaveLength(1);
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
    await join(mine.user.id, other.organization.id);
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

  it('counts only the unread ones in the unread view, and the unread ones of the filters', async () => {
    const read = await notify(mine, 'alert', 'read');
    await notify(mine, 'alert', 'unread');
    await notify(mine, 'system', 'other type');
    await call('PUT', `/${read.id}/read`);

    const all = (await call('GET', '?type=alert')).json();
    expect(all).toMatchObject({ total: 2, matchingUnread: 1, unreadCount: 2 });
    const unread = (await call('GET', '?type=alert&unreadOnly=true')).json();
    expect(unread).toMatchObject({ total: 1, matchingUnread: 1, unreadCount: 2 });
  });

  it('marks as read only what the filters match', async () => {
    await join(mine.user.id, other.organization.id);
    await notify(mine, 'alert', 'a');
    await notify(mine, 'system', 'b');
    await notify(mine, 'alert', 'elsewhere', other.organization.id);
    await notify(other, 'alert', 'theirs', mine.organization.id);

    const res = await call('PUT', `/read-all?type=alert&organizationId=${mine.organization.id}`, {});

    expect(res.statusCode).toBe(200);
    expect(await titles(true)).toEqual(['a']);
  });

  it('leaves unread what arrived after the list was loaded', async () => {
    await notify(mine, 'alert', 'seen');
    const newest = (await call('GET', '')).json().newest;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await notify(mine, 'alert', 'arrived later');

    expect((await call('PUT', `/read-all?before=${encodeURIComponent(newest)}`, {})).statusCode).toBe(200);

    expect(await titles(false)).toEqual(['arrived later']);
  });

  it('marks nothing when a filter is misspelled', async () => {
    await notify(mine, 'alert', 'a');

    expect((await call('PUT', '/read-all?tpye=alert', {})).statusCode).toBe(400);
    expect(await titles(false)).toEqual(['a']);
  });

  it('marks several as read and unread, never those of another user', async () => {
    const a = await notify(mine, 'alert', 'a');
    const b = await notify(mine, 'alert', 'b');
    await notify(mine, 'alert', 'c');
    const theirs = await notify(other, 'alert', 'theirs', mine.organization.id);

    const res = await call('PUT', '/read', { ids: [a.id, b.id, theirs.id], read: true });
    expect(res.statusCode).toBe(200);
    expect(await titles(true)).toEqual(['a', 'b']);

    await call('PUT', '/read', { ids: [b.id], read: false });
    expect(await titles(true)).toEqual(['a']);
  });

  it('deletes several, never those of another user', async () => {
    const a = await notify(mine, 'alert', 'a');
    const b = await notify(mine, 'alert', 'b');
    await notify(mine, 'alert', 'c');
    const theirs = await notify(other, 'alert', 'theirs', mine.organization.id);

    expect((await call('POST', '/delete', { ids: [a.id, b.id, theirs.id] })).statusCode).toBe(204);

    expect(await titles(false)).toEqual(['c', 'theirs']);
  });

  it('refuses a missing, empty or malformed list of ids', async () => {
    await notify(mine, 'alert', 'a');

    for (const body of [{}, { ids: [] }, { ids: ['1'] }]) {
      expect((await call('PUT', '/read', { ...body, read: true })).statusCode).toBe(400);
      expect((await call('POST', '/delete', body)).statusCode).toBe(400);
    }
    expect(await titles(false)).toEqual(['a']);
  });

  it('deletes only the unread ones when asked from the unread view', async () => {
    const read = await notify(mine, 'alert', 'read');
    await notify(mine, 'alert', 'unread');
    await call('PUT', `/${read.id}/read`);

    expect((await call('DELETE', '/all?unreadOnly=true')).statusCode).toBe(204);

    expect(await titles(true)).toEqual(['read']);
    expect(await titles(false)).toEqual([]);
  });
});
