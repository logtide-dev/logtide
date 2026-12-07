import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import { pipelineRoutes } from '../../../modules/log-pipeline/routes.js';
import { contextPlugin } from '../../../context/index.js';
import { capabilities } from '../../../capabilities/index.js';
import { createTestContext, createTestSession, createTestProject } from '../../helpers/index.js';

type Ctx = Awaited<ReturnType<typeof createTestContext>>;

let app: FastifyInstance;
let ctx: Ctx;
let token: string;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const CODE = 'capability.pipelines.max.limit_reached';
const steps = [{ type: 'parser', parser: 'json' }];

async function setLimit(orgId: string, limit: number) {
  await db
    .insertInto('organization_entitlements')
    .values({ organization_id: orgId, capability: 'pipelines.max', enabled: null, limit_value: limit })
    .execute();
  capabilities.invalidate(orgId);
}

async function insertPipeline(c: Ctx, projectId: string | null = null, name = 'Existing') {
  return db
    .insertInto('log_pipelines')
    .values({
      organization_id: c.organization.id,
      project_id: projectId,
      name,
      enabled: true,
      steps: JSON.stringify(steps) as any,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

function create(c: Ctx, t: string, projectId: string | null = null) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/pipelines?organizationId=${c.organization.id}`,
    headers: auth(t),
    payload: { projectId, name: 'New', steps },
  });
}

function importYaml(c: Ctx, t: string, projectId: string | null = null) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/pipelines/import-yaml?organizationId=${c.organization.id}`,
    headers: auth(t),
    payload: { projectId, yaml: 'name: Imported\nsteps:\n  - type: parser\n    parser: json\n' },
  });
}

async function pipelineCount(orgId: string) {
  const rows = await db.selectFrom('log_pipelines').select('id').where('organization_id', '=', orgId).execute();
  return rows.length;
}

beforeAll(async () => {
  app = Fastify();
  await app.register(contextPlugin);
  await app.register(pipelineRoutes, { prefix: '/api/v1/pipelines' });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  ctx = await createTestContext();
  token = (await createTestSession(ctx.user.id)).token;
  capabilities.invalidate(ctx.organization.id);
});

describe('pipelines.max enforcement', () => {
  it('blocks creation at the limit', async () => {
    await setLimit(ctx.organization.id, 1);
    await insertPipeline(ctx);
    const res = await create(ctx, token, ctx.project.id);
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe(CODE);
    expect(await pipelineCount(ctx.organization.id)).toBe(1);
  });

  it('allows creation under the limit', async () => {
    await setLimit(ctx.organization.id, 2);
    await insertPipeline(ctx);
    const res = await create(ctx, token, ctx.project.id);
    expect(res.statusCode).toBe(201);
  });

  it('is unlimited by default', async () => {
    await insertPipeline(ctx);
    await insertPipeline(ctx, ctx.project.id, 'Second');
    const res = await create(ctx, token, (await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id })).id);
    expect(res.statusCode).toBe(201);
  });

  it('is isolated per organization', async () => {
    await setLimit(ctx.organization.id, 1);
    await insertPipeline(ctx);
    const ctxB = await createTestContext();
    const tokenB = (await createTestSession(ctxB.user.id)).token;
    capabilities.invalidate(ctxB.organization.id);
    const res = await create(ctxB, tokenB);
    expect(res.statusCode).toBe(201);
  });

  it('answers 403 with the code for a YAML import of a new scope at the limit', async () => {
    await setLimit(ctx.organization.id, 1);
    await insertPipeline(ctx);
    const res = await importYaml(ctx, token, ctx.project.id);
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe(CODE);
    expect(await pipelineCount(ctx.organization.id)).toBe(1);
  });

  it('lets a YAML import replace an existing scope at the limit', async () => {
    await setLimit(ctx.organization.id, 1);
    await insertPipeline(ctx);
    const res = await importYaml(ctx, token, null);
    expect(res.statusCode).toBe(201);
    const rows = await db.selectFrom('log_pipelines').select('name').where('organization_id', '=', ctx.organization.id).execute();
    expect(rows).toEqual([{ name: 'Imported' }]);
  });

  it('still updates a pipeline when the organization is over the limit', async () => {
    const a = await insertPipeline(ctx, null, 'A');
    await insertPipeline(ctx, ctx.project.id, 'B');
    await setLimit(ctx.organization.id, 1);
    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/pipelines/${a.id}?organizationId=${ctx.organization.id}`,
      headers: auth(token),
      payload: { name: 'Renamed' },
    });
    expect(res.statusCode).toBe(200);
  });
});
