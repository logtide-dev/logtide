import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { db } from '../../../database/index.js';
import { reservoirReady } from '../../../database/reservoir.js';
import { pipelineRoutes } from '../../../modules/log-pipeline/routes.js';
import { metering } from '../../../modules/metering/index.js';
import { piiMaskingService } from '../../../modules/pii-masking/service.js';
import { createTestContext, createTestLog, createTestSession } from '../../helpers/index.js';

let app: FastifyInstance;
let ctx: Awaited<ReturnType<typeof createTestContext>>;
let token: string;

const PREFIX = '/api/v1/log-pipelines';
const STEPS = [{ type: 'grok', pattern: 'status %{INT:http_status:int}' }];

beforeAll(async () => {
  await reservoirReady;
  app = Fastify();
  await app.register(pipelineRoutes, { prefix: PREFIX });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await db.deleteFrom('log_pipelines').execute();
  await db.deleteFrom('pii_masking_rules').execute();
  await db.deleteFrom('metering_events').execute();
  ctx = await createTestContext();
  token = (await createTestSession(ctx.user.id)).token;
});

const preview = (payload: Record<string, unknown> = {}, sessionToken = token) =>
  app.inject({
    method: 'POST',
    url: `${PREFIX}/preview-rows`,
    headers: { Authorization: `Bearer ${sessionToken}` },
    payload: { organizationId: ctx.organization.id, projectId: ctx.project.id, steps: STEPS, ...payload },
  });
const get = (url: string) => app.inject({ method: 'GET', url, headers: { Authorization: `Bearer ${token}` } });

describe('POST /preview-rows', () => {
  it('shows what the steps and the masking rules give on the stored logs', async () => {
    await piiMaskingService.createRule(ctx.organization.id, {
      name: 'pw',
      displayName: 'pw',
      patternType: 'custom',
      regexPattern: 'password=\\S+',
      action: 'redact',
    });
    await createTestLog({
      projectId: ctx.project.id,
      message: 'password=hunter2 status 500',
      metadata: { line: 'user=bob' },
    });
    const record = vi.spyOn(metering, 'record');

    const res = await preview({
      steps: [
        ...STEPS,
        { type: 'grok', pattern: 'password=%{NOTSPACE:pwd}' },
        { type: 'grok', pattern: 'user=%{WORD:user}', source: 'line' },
      ],
    });

    expect(res.statusCode).toBe(200);
    expect(res.payload).not.toContain('hunter2');
    const body = res.json();
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0].added).toEqual({ http_status: 500, pwd: '[REDACTED]', user: 'bob' });
    expect(body.steps.map((s: { matchedRows: number }) => s.matchedRows)).toEqual([1, 1, 1]);
    expect(record).not.toHaveBeenCalled();
    const [row] = await db.selectFrom('logs').select('metadata').where('project_id', '=', ctx.project.id).execute();
    expect(row.metadata).toEqual({ line: 'user=bob' });
    record.mockRestore();
  });

  it('returns at most `limit` logs, only of the project', async () => {
    const other = await createTestContext();
    await createTestLog({ projectId: other.project.id, message: 'status 1' });
    for (const n of [2, 3, 4]) {
      await createTestLog({ projectId: ctx.project.id, message: `status ${n}` });
    }
    const res = await preview({ limit: 2 });
    expect(res.json().rows).toHaveLength(2);
    expect(res.payload).not.toContain('status 1');
  });

  it('gives no rows for a project without logs', async () => {
    const res = await preview();
    expect(res.statusCode).toBe(200);
    expect(res.json().rows).toEqual([]);
  });

  it('refuses a limit over 50', async () => {
    expect((await preview({ limit: 51 })).statusCode).toBe(400);
  });

  it('refuses who is not a member of the organization', async () => {
    const other = await createTestContext();
    const session = await createTestSession(other.user.id);
    expect((await preview({}, session.token)).statusCode).toBe(403);
  });

  it('does not read a project of another organization', async () => {
    const other = await createTestContext();
    expect((await preview({ projectId: other.project.id })).statusCode).toBe(404);
  });
});

describe('failures of the last 24 hours', () => {
  it('counts by reason, for this organization only', async () => {
    const other = await createTestContext();
    const row = await db
      .insertInto('log_pipelines')
      .values({ organization_id: ctx.organization.id, name: 'p', steps: JSON.stringify(STEPS) as never })
      .returning('id')
      .executeTakeFirstOrThrow();
    const event = (quantity: number, reason: string, over: { organizationId?: string; hoursAgo?: number } = {}) => ({
      organization_id: over.organizationId ?? ctx.organization.id,
      type: 'ingestion.pipeline_failed',
      quantity,
      time: new Date(Date.now() - (over.hoursAgo ?? 1) * 60 * 60 * 1000),
      metadata: { pipelineId: row.id, stepIndex: 0, reason },
    });
    await db
      .insertInto('metering_events')
      .values([
        event(3, 'error'),
        event(2, 'error'),
        event(4, 'timeout'),
        event(100, 'error', { hoursAgo: 25 }),
        event(100, 'error', { organizationId: other.organization.id }),
      ])
      .execute();

    const expected = { error: 5, timeout: 4, overload: 0 };
    const list = await get(`${PREFIX}?organizationId=${ctx.organization.id}`);
    expect(list.json().pipelines[0].failures24h).toEqual(expected);
    const one = await get(`${PREFIX}/${row.id}?organizationId=${ctx.organization.id}`);
    expect(one.json().pipeline.failures24h).toEqual(expected);
  });

  it('counts apart the logs for which no pipeline could be read', async () => {
    const other = await createTestContext();
    const event = (quantity: number, organizationId: string) => ({
      organization_id: organizationId,
      type: 'ingestion.pipeline_failed',
      quantity,
      time: new Date(),
      metadata: { pipelineId: null, stepIndex: null, reason: 'error' },
    });
    await db
      .insertInto('metering_events')
      .values([event(7, ctx.organization.id), event(100, other.organization.id)])
      .execute();

    const list = await get(`${PREFIX}?organizationId=${ctx.organization.id}`);
    expect(list.json().unreadableLogs24h).toBe(7);
  });
});

describe('POST /parse-yaml', () => {
  const parse = (yaml: string, sessionToken = token) =>
    app.inject({
      method: 'POST',
      url: `${PREFIX}/parse-yaml?organizationId=${ctx.organization.id}`,
      headers: { Authorization: `Bearer ${sessionToken}` },
      payload: { yaml },
    });

  it('returns the pipeline of the file without storing it', async () => {
    const res = await parse('name: n\nsteps:\n  - type: parser\n    parser: nginx');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: 'n', steps: [{ type: 'parser', parser: 'nginx' }] });
    expect(await db.selectFrom('log_pipelines').selectAll().execute()).toEqual([]);
  });

  it('names the step of a validation error', async () => {
    const res = await parse('steps:\n  - type: grok');
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('Step 1: pattern is required');
  });

  it('is for owners and admins of the organization', async () => {
    const other = await createTestContext();
    const session = await createTestSession(other.user.id);
    expect((await parse('steps: []', session.token)).statusCode).toBe(403);
  });
});

describe('rate limit of the preview', () => {
  it('is per user, and only for this route', async () => {
    const limited = Fastify();
    await limited.register(rateLimit, { max: 1000, timeWindow: '1 minute' });
    await limited.register(pipelineRoutes, { prefix: PREFIX });
    await limited.ready();
    const call = (sessionToken: string, organizationId: string, projectId: string) =>
      limited.inject({
        method: 'POST',
        url: `${PREFIX}/preview-rows`,
        headers: { Authorization: `Bearer ${sessionToken}` },
        payload: { organizationId, projectId, steps: [] },
      });

    for (let i = 0; i < 20; i++) {
      expect((await call(token, ctx.organization.id, ctx.project.id)).statusCode).toBe(200);
    }
    expect((await call(token, ctx.organization.id, ctx.project.id)).statusCode).toBe(429);
    // Another session of the same user is the same user.
    const again = await createTestSession(ctx.user.id);
    expect((await call(again.token, ctx.organization.id, ctx.project.id)).statusCode).toBe(429);
    const other = await createTestContext();
    const session = await createTestSession(other.user.id);
    expect((await call(session.token, other.organization.id, other.project.id)).statusCode).toBe(200);
    await limited.close();
  });
});
