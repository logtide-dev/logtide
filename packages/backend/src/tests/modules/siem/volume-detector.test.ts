/** Log volume detectors from stored logs to notices, detections and the API. */
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../database/index.js';
import { build } from '../../../server.js';
import { WINDOW_MS } from '../../../modules/anomaly/types.js';
import { runVolumePass } from '../../../modules/siem/detectors/volume/job.js';
import type { VolumeNotice } from '../../../modules/siem/detectors/volume/notify.js';
import { createTestSession } from '../../helpers/auth.js';
import { createTestProject, createTestUser } from '../../helpers/factories.js';
import { addOrgMember } from '../incidents/fixtures.js';
import { detectionsOf, incidentsOf, quietConsole, setup, testDetectionsOf, type Setup } from './grouping/helpers.js';

const MINUTE = 60_000;
const DAY = 86_400_000;
const PER_WINDOW = 20;
/** The last window end of the history; the detector is switched on just after it. */
const BASE = Math.floor((Date.now() - 2 * DAY) / WINDOW_MS) * WINDOW_MS;
const HISTORY_FROM = BASE - 16 * DAY;

/** When the pass runs, `n` windows after the switch on. */
const at = (n: number) => new Date(BASE + n * WINDOW_MS + 8 * MINUTE);
const window = (n: number) => BASE + n * WINDOW_MS;

/** `perWindow` logs in every window of [from, to). */
async function logs(projectId: string, service: string, from: number, to: number, perWindow = PER_WINDOW) {
  const step = WINDOW_MS / perWindow;
  const count = Math.round((to - from) / step);
  await sql`
    INSERT INTO logs (time, project_id, service, level, message)
    SELECT ${new Date(from)}::timestamptz + i * ${`${step} milliseconds`}::interval, ${projectId}::uuid, ${service}, 'info', 'm'
    FROM generate_series(0, ${sql.lit(count - 1)}) i`.execute(db);
}

/** The aggregate has its own refresh job: two at once are refused, so wait and ask again. */
async function settle(): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await sql`CALL refresh_continuous_aggregate('logs_minute_stats', NULL, NULL)`.execute(db);
      return;
    } catch (error) {
      if (attempt >= 20 || !String(error).includes('concurrent refresh')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

async function detector(s: Setup, services: string[], overrides: Record<string, unknown> = {}) {
  return db
    .insertInto('detectors')
    .values({
      organization_id: s.orgId,
      type: 'log_volume',
      name: 'Volume',
      state: 'production',
      severity: 'medium',
      opens_incident: false,
      config: JSON.stringify({
        services: services.map((service) => ({ projectId: s.projectId, service })),
        timezone: 'Europe/Rome',
        sensitivity: 'medium',
      }),
      ...overrides,
    } as never)
    .returningAll()
    .executeTakeFirstOrThrow();
}

function recorder() {
  const sent: VolumeNotice[] = [];
  return { sent, notify: async (n: VolumeNotice) => void sent.push(n) };
}

/** Runs the passes of windows `from` to `to`. */
async function passes(s: Setup, notify: (n: VolumeNotice) => Promise<void>, from: number, to: number) {
  for (let n = from; n <= to; n++) await runVolumePass({ now: at(n), notify, organizationIds: [s.orgId] });
}

const statesOf = (orgId: string) =>
  db.selectFrom('service_volume_states').selectAll().where('organization_id', '=', orgId).execute();

describe('volume detector job', () => {
  beforeEach(quietConsole);
  afterEach(() => vi.restoreAllMocks());

  it('tells a silence once, without incident, and tells when it is over', async () => {
    const s = await setup();
    // writes until window 2, again from window 9
    await logs(s.projectId, 'api', HISTORY_FROM, window(2));
    await logs(s.projectId, 'api', window(9), window(14));
    await settle();
    const d = await detector(s, ['api']);
    const out = recorder();

    await passes(s, out.notify, 0, 3);
    expect(out.sent).toEqual([]);
    await passes(s, out.notify, 4, 8);
    expect(out.sent).toMatchObject([{ action: 'trigger', title: expect.stringContaining('No logs: api') }]);
    await passes(s, out.notify, 9, 12);
    expect(out.sent).toMatchObject([{ action: 'trigger' }, { action: 'resolve' }]);
    expect(out.sent[1].key).toBe(out.sent[0].key);

    const detections = await detectionsOf(s.orgId);
    expect(detections).toHaveLength(1);
    expect(detections[0]).toMatchObject({ detector_id: d.id, category: 'reliability', grouping_state: 'apart', grouping_key: null });
    expect(await incidentsOf(s.orgId)).toHaveLength(0);
  });

  it('tells a rise once, and the same pass run twice says nothing more', async () => {
    const s = await setup();
    await logs(s.projectId, 'api', HISTORY_FROM, window(6));
    await logs(s.projectId, 'api', window(1), window(6), 300);
    await settle();
    await detector(s, ['api']);
    const out = recorder();

    await passes(s, out.notify, 0, 6);
    await passes(s, out.notify, 6, 6);
    expect(out.sent).toMatchObject([{ action: 'trigger', title: expect.stringContaining('Unusually many logs') }]);
  });

  it('never tells what was going on when it was switched on', async () => {
    const s = await setup();
    await logs(s.projectId, 'api', HISTORY_FROM, BASE - 8 * WINDOW_MS);
    await settle();
    await detector(s, ['api']);
    const out = recorder();

    await passes(s, out.notify, 0, 8);
    expect(out.sent).toEqual([]);
    expect(await detectionsOf(s.orgId)).toHaveLength(0);
  });

  it('in test stores the detection apart and tells nobody', async () => {
    const s = await setup();
    await logs(s.projectId, 'api', HISTORY_FROM, window(1));
    await settle();
    const d = await detector(s, ['api'], { state: 'test' });
    const out = recorder();

    await passes(s, out.notify, 0, 6);
    expect(out.sent).toEqual([]);
    expect(await detectionsOf(s.orgId)).toEqual([]);
    expect(await testDetectionsOf(s.orgId)).toMatchObject([
      { detector_id: d.id, sigma_rule_id: null, category: 'reliability', grouping_key: null },
    ]);
    const { last_fired_at } = await db.selectFrom('detectors').select('last_fired_at').where('id', '=', d.id).executeTakeFirstOrThrow();
    expect(last_fired_at).not.toBeNull();
  });

  it('after a stop tells what still holds, not what is past', async () => {
    const s = await setup();
    await logs(s.projectId, 'api', HISTORY_FROM, window(2));
    await logs(s.projectId, 'api', window(8), window(30));
    await logs(s.projectId, 'gone', HISTORY_FROM, window(2));
    await settle();
    await detector(s, ['api', 'gone']);
    const out = recorder();

    await passes(s, out.notify, 0, 0);
    await passes(s, out.notify, 24, 25);
    expect(out.sent).toMatchObject([{ action: 'trigger', title: expect.stringContaining('gone') }]);
  });

  it('tells services silent together once, and per service only after', async () => {
    const s = await setup();
    const services = ['a', 'b', 'c', 'd'];
    for (const service of services) await logs(s.projectId, service, HISTORY_FROM, window(1));
    await logs(s.projectId, 'd', window(1), window(12));
    for (const service of ['a', 'b', 'c']) await logs(s.projectId, service, window(6), window(12));
    await settle();
    await detector(s, services);
    const out = recorder();

    await passes(s, out.notify, 0, 5);
    expect(out.sent).toMatchObject([{ action: 'trigger', title: '3 services stopped writing together' }]);
    await passes(s, out.notify, 6, 10);
    expect(out.sent).toHaveLength(2);
    expect(out.sent[1]).toMatchObject({ action: 'resolve', key: out.sent[0].key });
  });

  it('holds silences while ingestion is refusing logs', async () => {
    const s = await setup();
    await logs(s.projectId, 'api', HISTORY_FROM, window(1));
    await settle();
    await detector(s, ['api']);
    const out = recorder();
    await db
      .insertInto('metering_events')
      .values({
        time: at(3),
        organization_id: s.orgId,
        project_id: s.projectId,
        type: 'ingestion.storage_failed',
        quantity: 10,
        metadata: { signal: 'logs', reason: 'unavailable' },
      })
      .execute();

    await passes(s, out.notify, 0, 4);
    expect(out.sent).toMatchObject([{ action: 'trigger', title: 'Log ingestion had trouble' }]);
    expect(await detectionsOf(s.orgId)).toHaveLength(0);
  });

  it('lets one worker at a time do the pass', async () => {
    const s = await setup();
    await logs(s.projectId, 'api', HISTORY_FROM, window(1));
    await settle();
    await detector(s, ['api']);
    const out = recorder();
    await passes(s, out.notify, 0, 2);
    await Promise.all([1, 2, 3].map(() => passes(s, out.notify, 3, 3)));
    await passes(s, out.notify, 4, 4);
    expect(out.sent).toHaveLength(1);
    expect(await detectionsOf(s.orgId)).toHaveLength(1);
  });

  it('says it is still learning when logs are kept too short', async () => {
    const s = await setup();
    await db.updateTable('organizations').set({ retention_days: 7 }).where('id', '=', s.orgId).execute();
    await logs(s.projectId, 'api', BASE - 5 * DAY, window(1));
    await settle();
    await detector(s, ['api']);
    const out = recorder();

    await passes(s, out.notify, 0, 4);
    expect(out.sent).toEqual([]);
    const [state] = await statesOf(s.orgId);
    expect(state.episodes).toMatchObject({ ready: false, readyAt: expect.any(String) });
  });

  it('forgets a project that was deleted, without a notice', async () => {
    const s = await setup();
    await logs(s.projectId, 'api', HISTORY_FROM, window(1));
    await settle();
    await detector(s, ['api']);
    const out = recorder();
    await passes(s, out.notify, 0, 0);
    await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', s.projectId).execute();
    await passes(s, out.notify, 1, 5);
    expect(out.sent).toEqual([]);
    expect(await statesOf(s.orgId)).toHaveLength(0);
  });
});

describe('volume detectors API', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await build({ logger: false });
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(quietConsole);
  afterEach(() => vi.restoreAllMocks());

  async function client(userId: string) {
    const { token } = await createTestSession(userId);
    return async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
      const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });
      return { status: res.statusCode, body: res.body ? res.json() : null };
    };
  }

  const URL = '/api/v1/siem/detectors';

  it('lists services, previews, creates, and keeps organizations apart', async () => {
    const s = await setup();
    const member = await createTestUser();
    await addOrgMember(s.orgId, member.id, 'member');
    const stranger = await setup();
    const second = await createTestProject({ organizationId: stranger.orgId, userId: stranger.user.id });
    const [owner, plain, other] = await Promise.all([client(s.user.id), client(member.id), client(stranger.user.id)]);
    const now = Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS;
    await logs(s.projectId, 'api', now - 16 * DAY, now - WINDOW_MS);
    await logs(second.id, 'secret', now - DAY, now - WINDOW_MS);
    await settle();
    const own = `organizationId=${s.orgId}`;
    const theirs = `organizationId=${stranger.orgId}`;
    const mine = { projectId: s.projectId, service: 'api' };
    const config = { services: [mine], timezone: 'Europe/Rome' };

    const listed = await plain('GET', `${URL}/log-volume/services?${own}`);
    expect(listed.body.services).toMatchObject([mine]);
    expect((await other('GET', `${URL}/log-volume/services?${own}`)).status).toBe(403);
    expect((await other('GET', `${URL}/log-volume/services?${theirs}&projectId=${s.projectId}`)).body.services).toEqual([]);

    const preview = await owner('POST', `${URL}/preview`, { organizationId: s.orgId, type: 'log_volume', config });
    expect(preview.body.services).toMatchObject([
      { service: 'api', enough: true, alerts: 0, recommended: true, reason: 'steady', silence: 'told' },
    ]);
    expect(
      (await other('POST', `${URL}/preview`, { organizationId: stranger.orgId, type: 'log_volume', config })).status,
    ).toBe(404);

    const body = { organizationId: s.orgId, type: 'log_volume', name: 'Volume', config };
    expect((await plain('POST', URL, body)).status).toBe(403);
    expect((await owner('POST', URL, { ...body, opensIncident: true })).status).toBe(400);
    const created = await owner('POST', URL, body);
    expect(created.body.detector).toMatchObject({
      state: 'test',
      opensIncident: false,
      severity: 'medium',
      config: { timezone: 'Europe/Rome', sensitivity: 'medium' },
    });
    const id = created.body.detector.id as string;

    const status = await plain('GET', `${URL}/${id}/services?${own}`);
    expect(status.body).toMatchObject({
      services: [{ service: 'api', status: 'starting', open: [] }],
      hold: null,
      retention: { shorterThanHistory: false },
    });
    expect((await other('GET', `${URL}/${id}/services?${theirs}`)).status).toBe(404);
    expect((await plain('GET', `${URL}?${own}`)).body.detectors[0].summary).toMatchObject({ services: 1 });
    expect((await plain('DELETE', `${URL}/${id}?${own}`)).status).toBe(403);
    expect((await owner('DELETE', `${URL}/${id}?${own}`)).status).toBe(204);
    const actions = await db
      .selectFrom('audit_log')
      .select('action')
      .where('organization_id', '=', s.orgId)
      .where('action', 'like', 'detector.%')
      .execute();
    expect(actions.map((a) => a.action).sort()).toEqual(['detector.created', 'detector.deleted']);
  });
});
