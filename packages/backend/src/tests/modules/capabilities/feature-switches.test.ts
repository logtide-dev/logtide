import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { db } from '../../../database/index.js';
import { exceptionsRoutes } from '../../../modules/exceptions/routes.js';
import { sessionsRoutes } from '../../../modules/sessions/routes.js';
import { webVitalsRoutes } from '../../../modules/web-vitals/routes.js';
import { capabilities } from '../../../capabilities/index.js';
import type { CapabilityName } from '../../../capabilities/registry.js';
import { createTestContext, createTestProject, truncateAllTables } from '../../helpers/index.js';

// The queue connection is mocked so the exception parsing and notification
// jobs can run in process.
const mockState = vi.hoisted(() => ({ queueAdd: vi.fn() }));
vi.mock('../../../queue/connection.js', () => ({
  createQueue: vi.fn(() => ({
    add: (...args: unknown[]) => mockState.queueAdd(...args),
    close: vi.fn(),
  })),
  createWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn() })),
  getConnection: () => null,
}));

const { sendMailMock, enqueueMock } = vi.hoisted(() => ({
  sendMailMock: vi.fn().mockResolvedValue({ messageId: 'id' }),
  enqueueMock: vi.fn(),
}));
vi.mock('nodemailer', () => ({
  default: { createTransport: vi.fn(() => ({ sendMail: sendMailMock })) },
}));
vi.mock('../../../modules/webhooks/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../modules/webhooks/index.js')>();
  return { ...actual, webhookDispatcher: { enqueue: enqueueMock } };
});

import { processExceptionParsing } from '../../../queue/jobs/exception-parsing.js';
import { processErrorNotification } from '../../../queue/jobs/error-notification.js';

type Ctx = Awaited<ReturnType<typeof createTestContext>>;

async function createSessionToken(userId: string) {
  const token = crypto.randomBytes(32).toString('hex');
  await db
    .insertInto('sessions')
    .values({ user_id: userId, token, expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000) })
    .execute();
  return token;
}

async function setSwitch(orgId: string, key: CapabilityName, enabled: boolean) {
  await db
    .deleteFrom('organization_entitlements')
    .where('organization_id', '=', orgId)
    .where('capability', '=', key)
    .execute();
  await db
    .insertInto('organization_entitlements')
    .values({ organization_id: orgId, capability: key, enabled, limit_value: null })
    .execute();
  capabilities.invalidate(orgId);
}

const uuid = () => crypto.randomUUID();

describe('feature switches', () => {
  beforeEach(async () => {
    await truncateAllTables();
    vi.clearAllMocks();
    sendMailMock.mockResolvedValue({ messageId: 'id' });
    enqueueMock.mockResolvedValue({ deliveryId: 'd' });
  });

  describe('errors.enabled', () => {
    let app: FastifyInstance;
    beforeAll(async () => {
      app = Fastify();
      await app.register(exceptionsRoutes);
      await app.ready();
    });
    afterAll(async () => {
      await app.close();
    });

    function routes(orgId: string, projectId: string) {
      const gid = uuid();
      const from = new Date(Date.now() - 3600_000).toISOString();
      const to = new Date().toISOString();
      return [
        { method: 'GET', url: `/api/v1/exceptions/by-log/${uuid()}?organizationId=${orgId}` },
        { method: 'GET', url: `/api/v1/exceptions/${uuid()}?organizationId=${orgId}` },
        { method: 'GET', url: `/api/v1/error-groups?organizationId=${orgId}` },
        { method: 'GET', url: `/api/v1/error-groups/top?organizationId=${orgId}` },
        { method: 'GET', url: `/api/v1/error-groups/${gid}?organizationId=${orgId}` },
        { method: 'PATCH', url: `/api/v1/error-groups/${gid}/status`, payload: { organizationId: orgId, status: 'resolved' } },
        { method: 'GET', url: `/api/v1/error-groups/${gid}/duplicates?organizationId=${orgId}` },
        { method: 'POST', url: `/api/v1/error-groups/${gid}/merge`, payload: { organizationId: orgId, sourceIds: [uuid()] } },
        { method: 'GET', url: `/api/v1/error-groups/${gid}/trend?organizationId=${orgId}` },
        { method: 'GET', url: `/api/v1/error-groups/${gid}/logs?organizationId=${orgId}` },
        { method: 'PATCH', url: `/api/v1/error-groups/${gid}`, payload: { organizationId: orgId, status: 'resolved' } },
        { method: 'POST', url: '/api/v1/error-groups/bulk', payload: { organizationId: orgId, ids: [gid], action: 'resolve' } },
        { method: 'GET', url: `/api/v1/error-groups/trends?organizationId=${orgId}&ids=${gid}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}` },
        { method: 'GET', url: `/api/v1/error-groups/by-trace/trace-1?organizationId=${orgId}&projectId=${projectId}` },
        { method: 'GET', url: `/api/v1/error-groups/${gid}/events?organizationId=${orgId}` },
      ] as Array<{ method: string; url: string; payload?: object }>;
    }

    async function inject(r: ReturnType<typeof routes>[number], token: string) {
      return app.inject({
        method: r.method as 'GET',
        url: r.url,
        payload: r.payload,
        headers: { Authorization: `Bearer ${token}` },
      });
    }

    it('answers 200 on a list route by default', async () => {
      const ctx = await createTestContext();
      const token = await createSessionToken(ctx.user.id);
      const res = await inject(routes(ctx.organization.id, ctx.project.id)[2], token);
      expect(res.statusCode).toBe(200);
    });

    it('answers 403 with the denial code on every route when off', async () => {
      const ctx = await createTestContext();
      const token = await createSessionToken(ctx.user.id);
      await setSwitch(ctx.organization.id, 'errors.enabled', false);
      const all = routes(ctx.organization.id, ctx.project.id);
      expect(all.length).toBe(15);
      for (const r of all) {
        const res = await inject(r, token);
        expect(res.statusCode, `${r.method} ${r.url}`).toBe(403);
        expect(res.json().code, `${r.method} ${r.url}`).toBe('capability.errors.enabled.denied');
      }
    });

    it('does not lock another organization', async () => {
      const a = await createTestContext();
      const b = await createTestContext();
      const tokenB = await createSessionToken(b.user.id);
      await setSwitch(a.organization.id, 'errors.enabled', false);
      const res = await inject(routes(b.organization.id, b.project.id)[2], tokenB);
      expect(res.statusCode).toBe(200);
    });

    it('keeps collecting while off and shows the history once back on', async () => {
      const ctx = await createTestContext();
      const token = await createSessionToken(ctx.user.id);
      await setSwitch(ctx.organization.id, 'errors.enabled', false);

      const message = 'TypeError: boom\n    at handler (/app/src/handler.js:10:5)\n    at run (/app/src/run.js:3:1)';
      const log = await db
        .insertInto('logs')
        .values({
          project_id: ctx.project.id,
          service: 'api',
          level: 'error',
          message,
          time: new Date(),
        } as never)
        .returningAll()
        .executeTakeFirstOrThrow();
      await processExceptionParsing({
        data: {
          logs: [{ id: log.id, message, level: 'error', service: 'api' }],
          organizationId: ctx.organization.id,
          projectId: ctx.project.id,
        },
      } as never);

      const stored = await db
        .selectFrom('error_groups')
        .select('id')
        .where('organization_id', '=', ctx.organization.id)
        .execute();
      expect(stored.length).toBe(1);

      const list = routes(ctx.organization.id, ctx.project.id)[2];
      expect((await inject(list, token)).statusCode).toBe(403);

      await setSwitch(ctx.organization.id, 'errors.enabled', true);
      const res = await inject(list, token);
      expect(res.statusCode).toBe(200);
      expect(res.json().groups.length).toBe(1);
    });

    it('notification job sends nothing while off and does not burn the cooldown', async () => {
      const ctx = await createTestContext();
      const fingerprint = crypto.randomBytes(8).toString('hex');
      await db
        .insertInto('error_groups')
        .values({
          organization_id: ctx.organization.id,
          project_id: ctx.project.id,
          fingerprint,
          exception_type: 'TestError',
          exception_message: 'm',
          first_seen: new Date(),
          last_seen: new Date(),
          occurrence_count: 1,
          status: 'open',
          language: 'nodejs',
          affected_services: ['api'],
        })
        .execute();
      const job = {
        id: 'j',
        attemptsMade: 0,
        progress: vi.fn(),
        data: {
          exceptionId: uuid(),
          organizationId: ctx.organization.id,
          projectId: ctx.project.id,
          fingerprint,
          exceptionType: 'TestError',
          exceptionMessage: 'm',
          language: 'nodejs',
          service: 'api',
          isNewErrorGroup: true,
        },
      } as never;
      const groupRow = () =>
        db
          .selectFrom('error_groups')
          .select('last_notified_at')
          .where('fingerprint', '=', fingerprint)
          .executeTakeFirstOrThrow();

      await setSwitch(ctx.organization.id, 'errors.enabled', false);
      await expect(processErrorNotification(job)).resolves.toBeUndefined();
      expect(sendMailMock).not.toHaveBeenCalled();
      expect(enqueueMock).not.toHaveBeenCalled();
      expect((await groupRow()).last_notified_at).toBeNull();
      const inApp = await db.selectFrom('notifications').select('id').execute();
      expect(inApp.length).toBe(0);

      await setSwitch(ctx.organization.id, 'errors.enabled', true);
      await processErrorNotification(job);
      expect((await groupRow()).last_notified_at).not.toBeNull();
    });
  });

  describe('sessions.enabled', () => {
    let app: FastifyInstance;
    beforeAll(async () => {
      app = Fastify();
      await app.register(sessionsRoutes, { prefix: '/api/v1/sessions' });
      await app.ready();
    });
    afterAll(async () => {
      await app.close();
    });

    async function seed(ctx: Ctx, sessionId: string) {
      await db
        .insertInto('logs')
        .values({
          project_id: ctx.project.id,
          service: 'web',
          level: 'info',
          message: 'click',
          time: new Date(),
          session_id: sessionId,
        } as never)
        .execute();
    }
    const urls = (ctx: Ctx) => [
      `/api/v1/sessions?projectId=${ctx.project.id}`,
      `/api/v1/sessions/s-1/events?projectId=${ctx.project.id}`,
    ];
    const get = (url: string, token: string) =>
      app.inject({ method: 'GET', url, headers: { Authorization: `Bearer ${token}` } });

    it('answers 200 by default', async () => {
      const ctx = await createTestContext();
      const token = await createSessionToken(ctx.user.id);
      expect((await get(urls(ctx)[0], token)).statusCode).toBe(200);
    });

    it('answers 403 with the denial code on every route when off', async () => {
      const ctx = await createTestContext();
      const token = await createSessionToken(ctx.user.id);
      await setSwitch(ctx.organization.id, 'sessions.enabled', false);
      for (const url of urls(ctx)) {
        const res = await get(url, token);
        expect(res.statusCode, url).toBe(403);
        expect(res.json().code, url).toBe('capability.sessions.enabled.denied');
      }
    });

    it('does not lock another organization', async () => {
      const a = await createTestContext();
      const b = await createTestContext();
      const tokenB = await createSessionToken(b.user.id);
      await setSwitch(a.organization.id, 'sessions.enabled', false);
      expect((await get(urls(b)[0], tokenB)).statusCode).toBe(200);
    });

    it('shows the sessions that arrived while off once back on', async () => {
      const ctx = await createTestContext();
      const token = await createSessionToken(ctx.user.id);
      await setSwitch(ctx.organization.id, 'sessions.enabled', false);
      await seed(ctx, 'sess-while-off');
      expect((await get(urls(ctx)[0], token)).statusCode).toBe(403);
      await setSwitch(ctx.organization.id, 'sessions.enabled', true);
      const res = await get(urls(ctx)[0], token);
      expect(res.statusCode).toBe(200);
      expect(res.json().sessions.map((s: { sessionId: string }) => s.sessionId)).toEqual(['sess-while-off']);
    });

    it('checks the switch of the organization of a project list', async () => {
      const ctx = await createTestContext();
      const token = await createSessionToken(ctx.user.id);
      const second = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      const url = `/api/v1/sessions?projectId=${ctx.project.id},${second.id}`;
      expect((await get(url, token)).statusCode).toBe(200);
      await setSwitch(ctx.organization.id, 'sessions.enabled', false);
      const res = await get(url, token);
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('capability.sessions.enabled.denied');
    });
  });

  describe('web_vitals.enabled', () => {
    let app: FastifyInstance;
    beforeAll(async () => {
      app = Fastify();
      await app.register(webVitalsRoutes, { prefix: '/api/v1/web-vitals' });
      await app.ready();
    });
    afterAll(async () => {
      await app.close();
    });

    const url = (ctx: Ctx) => {
      const to = new Date();
      const from = new Date(to.getTime() - 3600_000);
      return `/api/v1/web-vitals/summary?projectId=${ctx.project.id}&from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`;
    };
    const get = (u: string, token: string) =>
      app.inject({ method: 'GET', url: u, headers: { Authorization: `Bearer ${token}` } });

    it('answers 200 by default', async () => {
      const ctx = await createTestContext();
      const token = await createSessionToken(ctx.user.id);
      expect((await get(url(ctx), token)).statusCode).toBe(200);
    });

    it('answers 403 with the denial code when off, while sessions stay on', async () => {
      const ctx = await createTestContext();
      const token = await createSessionToken(ctx.user.id);
      await setSwitch(ctx.organization.id, 'web_vitals.enabled', false);
      const res = await get(url(ctx), token);
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('capability.web_vitals.enabled.denied');
    });

    it('does not lock another organization and recovers when switched back on', async () => {
      const a = await createTestContext();
      const b = await createTestContext();
      const tokenA = await createSessionToken(a.user.id);
      const tokenB = await createSessionToken(b.user.id);
      await setSwitch(a.organization.id, 'web_vitals.enabled', false);
      expect((await get(url(b), tokenB)).statusCode).toBe(200);
      expect((await get(url(a), tokenA)).statusCode).toBe(403);
      await setSwitch(a.organization.id, 'web_vitals.enabled', true);
      expect((await get(url(a), tokenA)).statusCode).toBe(200);
    });
  });
});
