import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import queryRoutes from '../../../modules/query/routes.js';
import metricsRoutes from '../../../modules/metrics/routes.js';
import tracesRoutes from '../../../modules/traces/routes.js';
import { createTestContext } from '../../helpers/factories.js';

// A date near the year 9999 once walked the calendar for ever and hung the API.
describe('far dates', () => {
  let app: FastifyInstance;
  let projectId: string;

  beforeAll(async () => {
    app = Fastify();
    app.addHook('onRequest', async (request: any) => {
      request.projectId = projectId;
      request.apiKeyScopes = ['full'];
    });
    await app.register(queryRoutes);
    await app.register(metricsRoutes, { prefix: '/api/v1/metrics' });
    await app.register(tracesRoutes);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    projectId = (await createTestContext()).project.id;
  });

  const range = 'from=9999-12-30T00:00:00Z&to=9999-12-31T23:00:00Z&timezone=Europe/Rome';

  it.each([
    `/api/v1/logs/aggregated?interval=1d&${range}`,
    `/api/v1/metrics/aggregate?metricName=m&interval=1d&${range}`,
    `/api/v1/traces/volume?${range}`,
  ])('refuses %s', async (url) => {
    const res = await app.inject({ method: 'GET', url: `${url}&projectId=${projectId}` });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('between 1900 and 2199');
    expect(await db.selectFrom('projects').select('id').where('id', '=', projectId).execute()).toHaveLength(1);
  });
});
