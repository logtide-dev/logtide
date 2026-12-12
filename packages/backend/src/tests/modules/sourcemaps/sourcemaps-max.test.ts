import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import { db } from '../../../database/index.js';
import { sourcemapsRoutes } from '../../../modules/sourcemaps/routes.js';
import { contextPlugin } from '../../../context/index.js';
import { capabilities } from '../../../capabilities/index.js';
import { createTestContext } from '../../helpers/factories.js';

type Ctx = Awaited<ReturnType<typeof createTestContext>>;

const CODE = 'capability.sourcemaps.max.limit_reached';
let app: FastifyInstance;
let ctx: Ctx;

function multipart(boundary: string, fields: Record<string, string>, fileName: string): Buffer {
  const CRLF = '\r\n';
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}${CRLF}Content-Disposition: form-data; name="${k}"${CRLF}${CRLF}${v}${CRLF}`));
  }
  parts.push(
    Buffer.from(
      `--${boundary}${CRLF}Content-Disposition: form-data; name="file"; filename="${fileName}"${CRLF}Content-Type: application/octet-stream${CRLF}${CRLF}{"version":3}${CRLF}`
    )
  );
  parts.push(Buffer.from(`--${boundary}--${CRLF}`));
  return Buffer.concat(parts);
}

function upload(c: Ctx, release = '1.0.0', fileName = 'app.js.map') {
  const boundary = 'b' + crypto.randomBytes(6).toString('hex');
  return app.inject({
    method: 'POST',
    url: '/api/v1/sourcemaps',
    headers: {
      'x-api-key': c.apiKey.plainKey,
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    payload: multipart(boundary, { release, fileName }, fileName),
  });
}

async function insertMap(c: Ctx, release = '1.0.0', fileName = 'app.js.map') {
  await db
    .insertInto('sourcemaps')
    .values({
      project_id: c.project.id,
      organization_id: c.organization.id,
      release,
      file_name: fileName,
      file_size: 1,
      storage_path: `${c.project.id}/${release}/${fileName}`,
    })
    .execute();
}

async function mapCount(orgId: string) {
  const rows = await db.selectFrom('sourcemaps').select('id').where('organization_id', '=', orgId).execute();
  return rows.length;
}

async function setLimit(orgId: string, limit: number) {
  await db
    .insertInto('organization_entitlements')
    .values({ organization_id: orgId, capability: 'sourcemaps.max', enabled: null, limit_value: limit })
    .execute();
  capabilities.invalidate(orgId);
}

beforeAll(async () => {
  app = Fastify();
  app.addHook('onRequest', async (request: any) => {
    const raw = request.headers['x-api-key'] as string | undefined;
    if (!raw) return;
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    const rec = await db.selectFrom('api_keys').select(['project_id', 'type']).where('key_hash', '=', hash).executeTakeFirst();
    if (rec) {
      request.projectId = rec.project_id;
      request.apiKeyType = rec.type;
    }
  });
  await app.register(contextPlugin);
  await app.register(sourcemapsRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  ctx = await createTestContext();
  capabilities.invalidate(ctx.organization.id);
});

describe('sourcemaps.max enforcement', () => {
  it('blocks an upload of a new file at the limit with 403 and the code', async () => {
    await setLimit(ctx.organization.id, 1);
    await insertMap(ctx);
    const res = await upload(ctx, '1.0.0', 'other.js.map');
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe(CODE);
    expect(await mapCount(ctx.organization.id)).toBe(1);
  });

  it('accepts a re-upload of the same release and file name at the limit', async () => {
    await setLimit(ctx.organization.id, 1);
    await insertMap(ctx);
    const res = await upload(ctx);
    expect(res.statusCode).toBe(201);
  });

  it('allows an upload under the limit', async () => {
    await setLimit(ctx.organization.id, 2);
    await insertMap(ctx);
    const res = await upload(ctx, '1.0.0', 'other.js.map');
    expect(res.statusCode).toBe(201);
  });

  it('is unlimited by default', async () => {
    await insertMap(ctx);
    await insertMap(ctx, '1.0.1');
    const res = await upload(ctx, '1.0.2');
    expect(res.statusCode).toBe(201);
  });

  it('is isolated per organization', async () => {
    await setLimit(ctx.organization.id, 1);
    await insertMap(ctx);
    const ctxB = await createTestContext();
    capabilities.invalidate(ctxB.organization.id);
    const res = await upload(ctxB);
    expect(res.statusCode).toBe(201);
  });
});
