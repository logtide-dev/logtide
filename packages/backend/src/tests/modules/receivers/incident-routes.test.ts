import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contextPlugin } from '../../../context/index.js';
import { db } from '../../../database/index.js';
import { receiversRoutes } from '../../../modules/receivers/routes.js';
import { createTestContext } from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';

const PAYLOAD = {
  status: 'firing',
  groupKey: 'g',
  alerts: [{ status: 'firing', labels: { alertname: 'Down', severity: 'critical' }, annotations: {} }],
};

describe('receivers that open incidents: routes', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify();
    await app.register(contextPlugin);
    await app.register(receiversRoutes, { prefix: '/api/v1/projects' });
    await app.ready();
  });
  afterAll(() => app.close());

  async function setup() {
    const ctx = await createTestContext();
    const { token } = await createTestSession(ctx.user.id);
    const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) => {
      const res = await app.inject({
        method,
        url: `/api/v1/projects/${ctx.project.id}/receivers${path}`,
        headers: { authorization: `Bearer ${token}` },
        payload,
      });
      return { status: res.statusCode, body: res.json() };
    };
    return { ...ctx, call };
  }

  const stored = async (projectId: string, orgId: string) => ({
    receivers: (await db.selectFrom('receivers').select('id').where('project_id', '=', projectId).execute()).length,
    incidents: (await db.selectFrom('incidents').select('id').where('organization_id', '=', orgId).execute()).length,
  });

  it('tries a pasted message without saving anything', async () => {
    const s = await setup();
    const res = await s.call('POST', '/test', { adapterType: 'alertmanager', payload: PAYLOAD });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ skipped: null, logCount: 0, incidents: [{ key: 'g', title: 'Down', severity: 'critical' }] });
    expect(await stored(s.project.id, s.organization.id)).toEqual({ receivers: 0, incidents: 0 });
    const bad = await s.call('POST', '/test', { adapterType: 'grafana', payload: { nope: 1 } });
    expect(bad.body).toMatchObject({ skipped: expect.stringContaining('not a Grafana webhook'), incidents: [] });
  });

  it('gives Grafana incidents and no notice unless asked, and leaves the others alone', async () => {
    const s = await setup();
    await s.call('POST', '', { name: 'g', adapterType: 'grafana' });
    await s.call('POST', '', { name: 'j', adapterType: 'generic' });
    const list = await s.call('GET', '');
    expect(Object.fromEntries(list.body.receivers.map((r: any) => [r.name, r.incidentSettings]))).toEqual({
      g: { output: 'incidents' },
      j: null,
    });
  });

  it('refuses settings that do not fit the type', async () => {
    const s = await setup();
    const github = await s.call('POST', '', { name: 'x', adapterType: 'github', incidentSettings: { output: 'both' } });
    const unmapped = await s.call('POST', '', { name: 'y', adapterType: 'generic', incidentSettings: { output: 'incidents' } });
    expect([github.status, unmapped.status]).toEqual([400, 400]);
    const created = await s.call('POST', '', { name: 'z', adapterType: 'github' });
    const patched = await s.call('PATCH', `/${created.body.id}`, { incidentSettings: { output: 'incidents' } });
    expect(patched.status).toBe(400);
  });

  it('is for owners and admins of that project', async () => {
    const s = await setup();
    const other = await setup();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${s.project.id}/receivers/test`,
      headers: { authorization: `Bearer ${(await createTestSession(other.user.id)).token}` },
      payload: { adapterType: 'alertmanager', payload: PAYLOAD },
    });
    expect(res.statusCode).toBe(404);
  });
});
