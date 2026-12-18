import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import { config } from '../../../config/index.js';
import { projectsRoutes } from '../../../modules/projects/routes.js';
import { projectsService } from '../../../modules/projects/service.js';
import {
  clearIngestProjectCache,
  getIngestProject,
  INGEST_PROJECT_TTL_MS,
} from '../../../modules/projects/trace-sampling.js';
import { getUsageBreakdown, meteringRecorder } from '../../../modules/metering/index.js';
import { readQuotaUsage } from '../../../capabilities/quota-usage.js';
import { CAPABILITIES, CAPABILITY_NAMES } from '../../../capabilities/registry.js';
import { meteringService } from '../../../modules/metering/index.js';
import {
  createTestApiKey,
  createTestOrganization,
  createTestProject,
  createTestUser,
} from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';

const HOUR_MS = 60 * 60 * 1000;

describe('project trace sampling', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await app.register(projectsRoutes, { prefix: '/api/v1/projects' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    clearIngestProjectCache();
    await meteringRecorder.flush();
    await db.deleteFrom('metering_events').execute();
  });

  async function setup(role: 'owner' | 'admin' | 'member' = 'owner') {
    const owner = await createTestUser({ email: `ts-${Date.now()}-${Math.random()}@example.com` });
    const org = await createTestOrganization({ ownerId: owner.id });
    const project = await createTestProject({ organizationId: org.id, userId: owner.id });
    let user = owner;
    if (role !== 'owner') {
      user = await createTestUser({ email: `tsm-${Date.now()}-${Math.random()}@example.com` });
      await db
        .insertInto('organization_members')
        .values({ user_id: user.id, organization_id: org.id, role })
        .execute();
    }
    const session = await createTestSession(user.id);
    return { owner, user, org, project, token: session.token };
  }

  const call = (token: string, method: 'GET' | 'PUT', projectId: string, payload?: unknown) =>
    app.inject({
      method,
      url: `/api/v1/projects/${projectId}/trace-sampling`,
      headers: { Authorization: `Bearer ${token}` },
      payload: payload as never,
    });

  const storedRate = async (projectId: string) => {
    const row = await db
      .selectFrom('projects')
      .select('trace_sample_rate')
      .where('id', '=', projectId)
      .executeTakeFirstOrThrow();
    return Number(row.trace_sample_rate);
  };

  const auditRows = (projectId: string) =>
    db
      .selectFrom('audit_log')
      .select(['action', 'metadata', 'organization_id'])
      .where('resource_id', '=', projectId)
      .where('action', '=', 'project.trace_sampling_changed')
      .execute();

  it('PS01 a new project stores every trace and has empty counters', async () => {
    const { project, token } = await setup();
    const res = await call(token, 'GET', project.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ rate: 100, storedSpans7d: 0, sampledOutSpans7d: 0, sampledOutSpans24h: 0, meteringEnabled: true });

    const body = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/projects/${project.id}`,
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
    expect(body.project.traceSampleRate).toBe(100);
  });

  it('PS01b says when the counters are not kept', async () => {
    const { project, token } = await setup();
    expect((await call(token, 'GET', project.id)).json().meteringEnabled).toBe(true);
    const before = config.METERING_ENABLED;
    (config as { METERING_ENABLED: boolean }).METERING_ENABLED = false;
    try {
      expect((await call(token, 'GET', project.id)).json().meteringEnabled).toBe(false);
    } finally {
      (config as { METERING_ENABLED: boolean }).METERING_ENABLED = before;
    }
  });

  it('PS02 owners and admins change the rate, audited once per change', async () => {
    for (const role of ['owner', 'admin'] as const) {
      const { org, project, user, token } = await setup(role);
      const res = await call(token, 'PUT', project.id, { rate: 25 });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ rate: 25, storedSpans7d: 0, sampledOutSpans7d: 0, sampledOutSpans24h: 0, meteringEnabled: true });
      expect((await call(token, 'GET', project.id)).json().rate).toBe(25);
      expect((await projectsService.getProjectById(project.id, user.id))?.traceSampleRate).toBe(25);

      // Saving the same rate again changes nothing and is not an audited change.
      expect((await call(token, 'PUT', project.id, { rate: 25 })).statusCode).toBe(200);
      const rows = await auditRows(project.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].organization_id).toBe(org.id);
      expect(rows[0].metadata).toMatchObject({ from: 100, to: 25 });
    }
  });

  it('PS03 takes 0.1 to 100 with up to 3 decimals', async () => {
    const { project, token } = await setup();
    for (const rate of [0.1, 12.345, 100]) {
      const res = await call(token, 'PUT', project.id, { rate });
      expect(res.statusCode).toBe(200);
      expect(res.json().rate).toBe(rate);
      expect(await storedRate(project.id)).toBe(rate);
    }
    await call(token, 'PUT', project.id, { rate: 50 });
    for (const rate of [0.05, 0, -1, 100.1, 'x', '25', 12.3456, null, undefined]) {
      const res = await call(token, 'PUT', project.id, { rate });
      expect(res.statusCode, String(rate)).toBe(400);
      expect(typeof res.json().error).toBe('string');
    }
    expect((await call(token, 'PUT', project.id, {})).statusCode).toBe(400);
    expect(await storedRate(project.id)).toBe(50);
  });

  it('PS04 members read only, other tenants see nothing, API keys cannot use it', async () => {
    const member = await setup('member');
    expect((await call(member.token, 'GET', member.project.id)).statusCode).toBe(200);
    expect((await call(member.token, 'PUT', member.project.id, { rate: 10 })).statusCode).toBe(403);

    const other = await setup();
    expect((await call(other.token, 'GET', member.project.id)).statusCode).toBe(404);
    expect((await call(other.token, 'PUT', member.project.id, { rate: 10 })).statusCode).toBe(404);

    const key = await createTestApiKey({ projectId: member.project.id });
    for (const headers of [{ 'x-api-key': key.plainKey }, { Authorization: `Bearer ${key.plainKey}` }]) {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/projects/${member.project.id}/trace-sampling`,
        headers: headers as Record<string, string>,
        payload: { rate: 10 },
      });
      expect(res.statusCode).toBe(401);
    }
    expect(await storedRate(member.project.id)).toBe(100);
    expect(await auditRows(member.project.id)).toHaveLength(0);

    await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', other.project.id).execute();
    expect((await call(other.token, 'PUT', other.project.id, { rate: 10 })).statusCode).toBe(409);
    expect(await storedRate(other.project.id)).toBe(100);
  });

  it('PS05 counts stored and sampled out spans of this project only', async () => {
    const { owner, org, project, token } = await setup();
    const second = await createTestProject({ organizationId: org.id, userId: owner.id });
    const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR_MS);
    const row = (projectId: string, type: string, quantity: number, time: Date) => ({
      time,
      organization_id: org.id,
      project_id: projectId,
      type,
      quantity,
      metadata: null,
    });
    await db
      .insertInto('metering_events')
      .values([
        row(project.id, 'spans.ingested', 60, at(2)),
        row(project.id, 'spans.ingested', 40, at(72)),
        row(project.id, 'spans.ingested.bytes', 99999, at(2)),
        row(project.id, 'ingestion.spans_sampled_out', 30, at(2)),
        row(project.id, 'ingestion.spans_sampled_out', 10, at(72)),
        row(project.id, 'ingestion.spans_sampled_out', 500, at(240)),
        row(project.id, 'spans.ingested', 500, at(240)),
        row(second.id, 'spans.ingested', 7, at(2)),
        row(second.id, 'ingestion.spans_sampled_out', 7, at(2)),
      ])
      .execute();

    expect((await call(token, 'GET', project.id)).json()).toEqual({
      rate: 100,
      storedSpans7d: 100,
      sampledOutSpans7d: 40,
      sampledOutSpans24h: 30,
      meteringEnabled: true,
    });
  });

  it('PS06 sampled out spans are not usage and count for no quota', async () => {
    const { org, project } = await setup();
    const now = new Date();
    await db
      .insertInto('metering_events')
      .values([
        { time: now, organization_id: org.id, project_id: project.id, type: 'spans.ingested', quantity: 5, metadata: null },
        {
          time: now,
          organization_id: org.id,
          project_id: project.id,
          type: 'ingestion.spans_sampled_out',
          quantity: 1000,
          metadata: null,
        },
      ])
      .execute();
    const usage = await getUsageBreakdown({
      organizationId: org.id,
      from: new Date(now.getTime() - HOUR_MS),
      to: new Date(now.getTime() + HOUR_MS),
      includeValueBreakdowns: false,
    });
    expect(usage.byType).toEqual([{ type: 'spans.ingested', quantity: 5 }]);

    let quotas = 0;
    for (const name of CAPABILITY_NAMES) {
      const def = CAPABILITIES[name];
      if (def.kind !== 'quota') continue;
      quotas++;
      const used = await readQuotaUsage(meteringService, org.id, def, new Date(now.getTime() + 1000));
      expect(used, name).toBe(name === 'tracing.max_spans_monthly' ? 5 : 0);
    }
    expect(quotas).toBeGreaterThan(0);
  });

  describe('rate cache of the ingest path', () => {
    it('reads the project once per lifetime', async () => {
      const { org, project } = await setup();
      expect(await getIngestProject(project.id, 1000)).toEqual({ organizationId: org.id, traceSampleRate: 100 });

      // A change made by another process is seen when the entry expires.
      await db.updateTable('projects').set({ trace_sample_rate: 10 }).where('id', '=', project.id).execute();
      expect((await getIngestProject(project.id, 1000 + INGEST_PROJECT_TTL_MS - 1))?.traceSampleRate).toBe(100);
      expect((await getIngestProject(project.id, 1000 + INGEST_PROJECT_TTL_MS))?.traceSampleRate).toBe(10);
    });

    it('sees a change made through the API at once', async () => {
      const { project, token } = await setup();
      expect((await getIngestProject(project.id))?.traceSampleRate).toBe(100);
      await call(token, 'PUT', project.id, { rate: 25 });
      expect((await getIngestProject(project.id))?.traceSampleRate).toBe(25);
    });

    it('does not keep a read that a change overtook', async () => {
      const { project, token } = await setup();
      const slow = getIngestProject(project.id);
      await call(token, 'PUT', project.id, { rate: 25 });
      await slow;
      expect((await getIngestProject(project.id))?.traceSampleRate).toBe(25);
    });

    describe('when the database does not answer', () => {
      afterEach(() => vi.restoreAllMocks());
      const breakLookup = () =>
        vi.spyOn(db, 'selectFrom').mockImplementation(() => {
          throw new Error('Connection terminated');
        });

      it('uses the expired entry and says so once', async () => {
        const { org, project, token } = await setup();
        await call(token, 'PUT', project.id, { rate: 25 });
        await getIngestProject(project.id, 1000);
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        const lookup = breakLookup();
        const late = 1000 + 100 * INGEST_PROJECT_TTL_MS;
        for (let i = 0; i < 3; i++) {
          expect(await getIngestProject(project.id, late + i * INGEST_PROJECT_TTL_MS)).toEqual({ organizationId: org.id, traceSampleRate: 25 });
        }
        expect(log).toHaveBeenCalledTimes(1);
        // The next requests do not wait for the database again within the lifetime.
        lookup.mockClear();
        await getIngestProject(project.id, late + 2 * INGEST_PROJECT_TTL_MS + 1);
        expect(lookup).not.toHaveBeenCalled();

        // It is back: the new rate is read, and a later failure is logged again.
        lookup.mockRestore();
        await db.updateTable('projects').set({ trace_sample_rate: 50 }).where('id', '=', project.id).execute();
        expect((await getIngestProject(project.id, late + 9 * INGEST_PROJECT_TTL_MS))?.traceSampleRate).toBe(50);
        breakLookup();
        await getIngestProject(project.id, late + 20 * INGEST_PROJECT_TTL_MS);
        expect(log).toHaveBeenCalledTimes(2);
      });

      it('keeps everything without an entry, and does not remember that', async () => {
        const { org, project } = await setup();
        await db.updateTable('projects').set({ trace_sample_rate: 25 }).where('id', '=', project.id).execute();
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        const lookup = breakLookup();
        for (let i = 0; i < 2; i++) {
          expect(await getIngestProject(project.id, 1000, org.id)).toEqual({ organizationId: org.id, traceSampleRate: 100 });
        }
        expect(log).toHaveBeenCalledTimes(1);
        lookup.mockRestore();
        expect((await getIngestProject(project.id, 1001, org.id))?.traceSampleRate).toBe(25);
      });
    });

    it('does not remember an unknown project', async () => {
      expect(await getIngestProject('00000000-0000-4000-8000-000000000000')).toBeNull();
    });
  });
});
