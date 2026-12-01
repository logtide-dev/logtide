import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import { accessTokensRoutes } from '../../../modules/access-tokens/routes.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { contextPlugin } from '../../../context/index.js';
import { capabilities } from '../../../capabilities/index.js';
import { createTestContext } from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';

describe('access_tokens.max enforcement', () => {
  let app: FastifyInstance;
  let orgId: string;
  let userId: string;
  let headers: Record<string, string>;

  beforeAll(async () => {
    app = Fastify();
    await app.register(contextPlugin);
    await app.register(accessTokensRoutes, { prefix: '/api/v1/access-tokens' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    const ctx = await createTestContext();
    orgId = ctx.organization.id;
    userId = ctx.user.id;
    const session = await createTestSession(userId);
    headers = { Authorization: `Bearer ${session.token}` };
    capabilities.invalidate(orgId);
  });

  const setLimit = async (id: string, limit: number) => {
    await db
      .insertInto('organization_entitlements')
      .values({ organization_id: id, capability: 'access_tokens.max', enabled: null, limit_value: limit })
      .execute();
    capabilities.invalidate(id);
  };

  const seedToken = (organizationId: string, uid: string) =>
    accessTokensService.create({
      ownerType: 'organization',
      organizationId,
      userId: null,
      createdBy: uid,
      name: 'seed',
      scopes: ['logs'],
      allProjects: true,
      projectIds: [],
      expiresAt: null,
    });

  const createOrgToken = (id: string) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/access-tokens/organizations/${id}`,
      headers,
      payload: { name: 'T', scopes: ['logs'], allProjects: true, projectIds: [], expiresAt: null },
    });

  it('rejects creation when the org is at the limit', async () => {
    await setLimit(orgId, 1);
    await seedToken(orgId, userId);

    const res = await createOrgToken(orgId);
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('capability.access_tokens.max.limit_reached');
  });

  it('allows creation when under the limit', async () => {
    await setLimit(orgId, 2);
    await seedToken(orgId, userId);

    const res = await createOrgToken(orgId);
    expect(res.statusCode).toBe(201);
  });

  it('allows creation when unlimited', async () => {
    await seedToken(orgId, userId);
    await seedToken(orgId, userId);
    const res = await createOrgToken(orgId);
    expect(res.statusCode).toBe(201);
  });

  it('does not count another organization tokens', async () => {
    await setLimit(orgId, 1);
    const other = await createTestContext();
    await seedToken(other.organization.id, other.user.id);
    await seedToken(other.organization.id, other.user.id);

    const res = await createOrgToken(orgId);
    expect(res.statusCode).toBe(201);
  });

  it('does not apply the limit to personal tokens', async () => {
    await setLimit(orgId, 1);
    await seedToken(orgId, userId);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/access-tokens',
      headers,
      payload: { name: 'P', scopes: ['logs'], allProjects: true, projectIds: [], expiresAt: null },
    });
    expect(res.statusCode).toBe(201);
  });
});
