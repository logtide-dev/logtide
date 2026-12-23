/** Log volume detectors from stored logs to notices, detections and the API. */
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../../config/index.js';
import { db } from '../../../database/index.js';
import { build } from '../../../server.js';
import { localSlot } from '../../../modules/anomaly/baseline.js';
import { WINDOW_MS } from '../../../modules/anomaly/types.js';
import { notificationChannelsService } from '../../../modules/notification-channels/index.js';
import { ALIVE_KEY, isKnown, withBeat, type Alive } from '../../../modules/siem/detectors/volume/alive.js';
import { updateDetector } from '../../../modules/siem/detectors/service.js';
import { runVolumePass, type PassOptions } from '../../../modules/siem/detectors/volume/job.js';
import { webhookDispatcher } from '../../../modules/webhooks/index.js';
import { settingsService } from '../../../modules/settings/service.js';
import { beat } from '../../../modules/siem/detectors/volume/alive.js';
import { BullMQQueueAdapter } from '../../../queue/adapters/bullmq-adapter.js';
import {
  deliverVolumeNotice,
  LEASE_MS,
  resendPendingNotices,
  VOLUME_NOTICE_QUEUE,
  type VolumeNotice,
} from '../../../modules/siem/detectors/volume/notify.js';
import { WEBHOOK_DELIVERY_QUEUE } from '../../../modules/webhooks/queues.js';
import { createWorker } from '../../../queue/connection.js';
import { processWebhookDelivery } from '../../../queue/jobs/webhook-delivery.js';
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
async function logs(projectId: string, service: string, from: number, to: number, perWindow = PER_WINDOW, level = 'info') {
  const step = WINDOW_MS / perWindow;
  const count = Math.round((to - from) / step);
  await sql`
    INSERT INTO logs (time, project_id, service, level, message)
    SELECT ${new Date(from)}::timestamptz + i * ${`${step} milliseconds`}::interval, ${projectId}::uuid, ${service}, ${level}, 'm'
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

/** The sign that ingestion could take logs during these times. */
async function receiving(ranges: [number, number][] = [[HISTORY_FROM - DAY, BASE + 30 * DAY]]): Promise<void> {
  const value = JSON.stringify({ since: HISTORY_FROM - DAY, ranges });
  await db
    .insertInto('system_settings')
    .values({ key: ALIVE_KEY, value, description: null, updated_by: null })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
    .execute();
}

async function detector(s: Setup, services: string[], overrides: Record<string, unknown> = {}) {
  await receiving();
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
async function passes(
  s: Setup,
  notify: (n: VolumeNotice) => Promise<void>,
  from: number,
  to: number,
  extra: PassOptions = {},
) {
  for (let n = from; n <= to; n++) await runVolumePass({ ...extra, now: at(n), notify, organizationIds: [s.orgId] });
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

  it('once promoted does not tell what began in test, and tells what comes next', async () => {
    const s = await setup();
    await logs(s.projectId, 'api', HISTORY_FROM, window(1));
    await logs(s.projectId, 'api', window(10), window(16));
    await settle();
    const d = await detector(s, ['api'], { state: 'test' });
    const out = recorder();

    await passes(s, out.notify, 0, 4);
    await updateDetector(s.orgId, d.id, { state: 'production' });
    await passes(s, out.notify, 5, 15);
    expect(out.sent).toEqual([]);
    await passes(s, out.notify, 16, 20);
    expect(out.sent).toMatchObject([{ action: 'trigger', title: expect.stringContaining('No logs') }]);
  });

  it('tells a rise of errors, and that it is over after four quiet hours', async () => {
    const s = await setup();
    await logs(s.projectId, 'api', HISTORY_FROM, window(26));
    await logs(s.projectId, 'api', window(1), window(5), 60, 'error');
    await settle();
    await detector(s, ['api']);
    const out = recorder();

    await passes(s, out.notify, 0, 20);
    expect(out.sent).toMatchObject([{ action: 'trigger', title: expect.stringContaining('Unusually many errors') }]);
    await passes(s, out.notify, 21, 24);
    expect(out.sent).toMatchObject([{ action: 'trigger' }, { action: 'resolve' }]);
  });

  it('waits for a sender that is late instead of calling it silent, and still sees it stop', async () => {
    const s = await setup();
    // 45 minutes late: at each pass the three newest windows have not arrived
    await logs(s.projectId, 'api', HISTORY_FROM, window(-3));
    await settle();
    await detector(s, ['api']);
    const out = recorder();

    await passes(s, out.notify, 0, 0);
    for (let n = 1; n <= 12; n++) {
      await logs(s.projectId, 'api', window(n - 4), window(n - 3));
      await settle();
      await passes(s, out.notify, n, n);
    }
    expect(out.sent).toEqual([]);
    expect((await statesOf(s.orgId))[0].delay_windows).toBe(3);

    await passes(s, out.notify, 13, 20);
    expect(out.sent).toMatchObject([{ action: 'trigger', title: expect.stringContaining('No logs') }]);
  });

  it('says nothing about what an exception takes', async () => {
    const s = await setup();
    await logs(s.projectId, 'api', HISTORY_FROM, window(1));
    await settle();
    const d = await detector(s, ['api']);
    await db
      .insertInto('sigma_rule_exceptions')
      .values({
        organization_id: s.orgId,
        sigma_rule_id: null,
        detector_id: d.id,
        conditions: JSON.stringify([{ field: 'service', operator: 'equals', values: ['api'] }]),
        reason: 'maintenance',
        expires_at: null,
        created_by: s.user.id,
      } as never)
      .execute();
    const out = recorder();

    await passes(s, out.notify, 0, 6);
    expect(out.sent).toEqual([]);
    expect(await detectionsOf(s.orgId)).toHaveLength(0);
  });

  it('holds silences while the ingestion buffer is behind', async () => {
    const s = await setup();
    await logs(s.projectId, 'api', HISTORY_FROM, window(1));
    await settle();
    await detector(s, ['api']);
    const out = recorder();

    await passes(s, out.notify, 0, 4, { backlog: async () => 10 * MINUTE });
    expect(out.sent).toMatchObject([{ action: 'trigger', title: 'Log ingestion had trouble' }]);
  });

  it('says once that logs cannot be counted for an hour, and once that they can again', async () => {
    const s = await setup();
    await logs(s.projectId, 'api', HISTORY_FROM, window(12));
    await settle();
    await detector(s, ['api']);
    const out = recorder();
    const broken: PassOptions = {
      source: {
        engine: 'clickhouse',
        db,
        reservoir: {
          histogram: async () => {
            throw new Error('storage down');
          },
        },
      },
    };

    await passes(s, out.notify, 0, 0);
    await passes(s, out.notify, 1, 4, broken);
    expect(out.sent).toEqual([]);
    await passes(s, out.notify, 5, 7, broken);
    expect(out.sent).toMatchObject([{ action: 'trigger', title: 'Log volume cannot be checked' }]);
    await passes(s, out.notify, 8, 10);
    expect(out.sent).toMatchObject([{ action: 'trigger' }, { action: 'resolve' }]);
    expect(out.sent[1].key).toBe(out.sent[0].key);
  });

  it('delivers to a webhook and an email address through the queue', async () => {
    const received: string[] = [];
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        received.push(body);
        response.end('ok');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const allowed = config.MONITOR_ALLOW_PRIVATE_TARGETS;
    config.MONITOR_ALLOW_PRIVATE_TARGETS = true;
    const workers = [
      createWorker<VolumeNotice>(VOLUME_NOTICE_QUEUE, async (job) => deliverVolumeNotice(job.data)),
      createWorker(WEBHOOK_DELIVERY_QUEUE, async (job) => processWebhookDelivery(job as never)),
    ];
    try {
      const s = await setup();
      const address = `ops-${s.orgId}@example.com`;
      const port = (server.address() as AddressInfo).port;
      const hook = await notificationChannelsService.createChannel(s.orgId, {
        name: 'Hook',
        type: 'webhook',
        config: { url: `http://127.0.0.1:${port}/volume` },
      });
      const mail = await notificationChannelsService.createChannel(s.orgId, {
        name: 'Ops',
        type: 'email',
        config: { recipients: [address] },
      });
      await logs(s.projectId, 'api', HISTORY_FROM, window(1));
      await settle();
      await detector(s, ['api'], { channel_ids: [hook.id, mail.id] });

      // The real path: the pass queues, the workers deliver.
      for (let n = 0; n <= 4; n++) await runVolumePass({ now: at(n), organizationIds: [s.orgId] });

      const mails = async () => {
        const res = await fetch(`http://localhost:8025/api/v2/search?kind=to&query=${encodeURIComponent(address)}`);
        return ((await res.json()) as { items: { Content: { Headers: Record<string, string[]> } }[] }).items;
      };
      await vi.waitFor(
        async () => {
          expect(received).toHaveLength(1);
          expect(await mails()).toHaveLength(1);
        },
        { timeout: 20_000, interval: 250 },
      );
      expect(JSON.parse(received[0])).toMatchObject({
        type: 'channel.notification',
        data: { title: expect.stringContaining('No logs: api'), metadata: { category: 'reliability', status: 'open' } },
      });
      expect((await mails())[0].Content.Headers.Subject[0]).toContain('No logs: api');
    } finally {
      config.MONITOR_ALLOW_PRIVATE_TARGETS = allowed;
      await Promise.all(workers.map((w) => w.close()));
      await new Promise((resolve) => server.close(resolve));
    }
  });

  async function hooked() {
    const s = await setup();
    const hook = await notificationChannelsService.createChannel(s.orgId, {
      name: 'Hook',
      type: 'webhook',
      config: { url: 'https://hooks.example.com/volume' },
    });
    const notice: VolumeNotice = {
      organizationId: s.orgId,
      detectorId: crypto.randomUUID(),
      projectId: s.projectId,
      severity: 'medium',
      channelIds: [hook.id],
      action: 'trigger',
      key: `k-${crypto.randomUUID()}`,
      title: 'No logs: api',
      message: 'api has written no logs.',
    };
    const bell = () => db.selectFrom('notifications').select('id').where('organization_id', '=', s.orgId).execute();
    const kept = () => db.selectFrom('system_settings').select('key').where('key', 'like', 'volume_outbox:%').execute();
    return { s, notice, bell, kept };
  }

  it('sends again what was refused, and only to who refused it', async () => {
    const { notice, bell, kept } = await hooked();
    const send = vi
      .spyOn(webhookDispatcher, 'enqueue')
      .mockRejectedValueOnce(new Error('queue down'))
      .mockResolvedValue({ deliveryId: 'x' });

    await expect(deliverVolumeNotice(notice)).rejects.toThrow('not handed over');
    expect(await kept()).toHaveLength(1);
    // The marks of a notice on its way are not shown among the settings.
    const marks = (keys: object) => Object.keys(keys).filter((k) => k.startsWith('volume_'));
    expect(marks(await settingsService.getAll())).toEqual([]);
    expect(marks(await settingsService.getAllValues())).toEqual([]);
    await deliverVolumeNotice(notice);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await bell()).toHaveLength(1);
    expect(await kept()).toEqual([]);

    await deliverVolumeNotice(notice);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('sends again after a process died between the claim and the hand-over', async () => {
    const { notice, kept } = await hooked();
    // The first process never gets an answer: it died there.
    const send = vi.spyOn(webhookDispatcher, 'enqueue').mockReturnValueOnce(new Promise(() => {}));
    void deliverVolumeNotice(notice);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    send.mockResolvedValue({ deliveryId: 'x' });

    // While the claim holds, nobody else sends, and it is not taken for delivered.
    await expect(deliverVolumeNotice(notice)).rejects.toThrow('not handed over');
    expect(send).toHaveBeenCalledTimes(1);
    expect(await kept()).toHaveLength(1);

    // The pass finds it once the claim is old.
    const again: VolumeNotice[] = [];
    await resendPendingNotices(new Date(Date.now() + LEASE_MS + MINUTE), async (n) => void again.push(n));
    expect(again).toEqual([notice]);
    // Time passes for the claims: written again, since the table stamps every change with the present.
    const claims = await db.deleteFrom('system_settings').where('key', 'like', 'volume_notice:%').returning(['key', 'value']).execute();
    await db
      .insertInto('system_settings')
      .values(
        claims.map((c) => ({
          key: c.key,
          value: JSON.stringify(c.value),
          description: null,
          updated_by: null,
          updated_at: new Date(Date.now() - LEASE_MS - MINUTE),
        })),
      )
      .execute();
    await deliverVolumeNotice(again[0]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await kept()).toEqual([]);
  });

  it('keeps no delivery that the queue did not accept', async () => {
    const { s, notice } = await hooked();
    vi.spyOn(BullMQQueueAdapter.prototype, 'add').mockRejectedValueOnce(new Error('redis down'));
    const event = {
      organizationId: s.orgId,
      eventType: 'channel.notification' as const,
      eventId: notice.key,
      url: 'https://hooks.example.com/volume',
      payload: {},
    };
    await expect(webhookDispatcher.enqueue(event as never)).rejects.toThrow('redis down');
    const rows = await db.selectFrom('webhook_deliveries').select('id').where('organization_id', '=', s.orgId).execute();
    expect(rows).toEqual([]);
  });

  it('reads a small part of what it keeps to judge 200 services', async () => {
    const s = await setup();
    const services = Array.from({ length: 200 }, (_, i) => `svc-${i}`);
    const d = await detector(s, services);
    const first = window(-35 * 96);
    // twenty services at a time, within the statement timeout
    for (let from = 0; from < 200; from += 20) {
      await sql`
        INSERT INTO service_volume_windows (organization_id, project_id, detector_id, service, window_start, total, errors, first_total)
        SELECT ${s.orgId}::uuid, ${s.projectId}::uuid, ${d.id}::uuid, 'svc-' || n, ${new Date(first)}::timestamptz + i * interval '15 minutes', 1, 0, 1
        FROM generate_series(${sql.lit(from)}, ${sql.lit(from + 19)}) n, generate_series(0, ${sql.lit(35 * 96 - 1)}) i`.execute(db);
    }
    // the newest hours of logs, one per window and service
    await sql`
      INSERT INTO logs (time, project_id, service, level, message)
      SELECT ${new Date(window(-12))}::timestamptz + i * interval '15 minutes' + interval '1 second', ${s.projectId}::uuid, 'svc-' || n, 'info', 'm'
      FROM generate_series(0, 199) n, generate_series(0, 12) i`.execute(db);
    await settle();
    const days: Record<string, [number, number]> = {};
    for (let t = first; t < window(0); t += WINDOW_MS) {
      const day = String(localSlot(new Date(t), 'Europe/Rome').day);
      days[day] = [(days[day]?.[0] ?? 0) + 1, (days[day]?.[1] ?? 0) + 1];
    }
    await db
      .insertInto('service_volume_states')
      .values(
        services.map((service) => ({
          organization_id: s.orgId,
          project_id: s.projectId,
          detector_id: d.id,
          service,
          watched_since: new Date(window(-96)),
          judged_until: new Date(window(0)),
          episodes: JSON.stringify({ open: {}, ready: true, silence: true, readyAt: null, first: new Date(first).toISOString(), days }),
        })),
      )
      .execute();

    const kept = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM service_volume_windows WHERE detector_id = ${d.id}::uuid`.execute(db);
    const result = await runVolumePass({
      now: at(1),
      notify: recorder().notify,
      organizationIds: [s.orgId],
      budgetMs: 600_000,
    });

    // Before, a pass read everything kept: 200 services times 3,360 windows.
    expect(kept.rows[0].n).toBe(672_000);
    // Now, per service: the nine last windows, and of the five weeks only the local
    // hours of the windows being judged (one hour, or two across the turn of one).
    const hourOf = (t: number) => Math.floor(localSlot(new Date(t), 'Europe/Rome').slot / 4);
    const hours = new Set([-2, -1, 0].map((n) => hourOf(window(n))));
    let perService = 0;
    const kept35 = at(1).getTime() - 35 * DAY;
    for (let t = first; t < window(0); t += WINDOW_MS) {
      if (t < kept35) continue;
      if (t >= window(-9) || hours.has(hourOf(t))) perService++;
    }
    expect(perService).toBeLessThan(35 * 8 + 10);
    expect(result.windowsRead).toBe(200 * perService);
    const [state] = await statesOf(s.orgId);
    expect(state.episodes).toMatchObject({ ready: true, open: {} });
  }, 240_000);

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

  it.each([
    ['while the worker kept running', [0, 1, 2, 3, 4, 5]],
    ['with the worker down too', [0, 1, 5]],
  ])('reports no silence for the time LogTide was down, %s', async (_, ran) => {
    const s = await setup();
    // Everything stops at once and comes back an hour and a half later.
    for (const service of ['api', 'web']) {
      await logs(s.projectId, service, HISTORY_FROM, window(1));
      await logs(s.projectId, service, window(7), window(12));
    }
    await settle();
    await detector(s, ['api', 'web']);
    await receiving([
      [HISTORY_FROM - DAY, window(1)],
      [window(7), BASE + 30 * DAY],
    ]);
    const out = recorder();

    for (const n of ran) await passes(s, out.notify, n, n);
    await passes(s, out.notify, 6, 11);
    expect(out.sent).toEqual([]);
    const down = await db
      .selectFrom('service_volume_windows')
      .select('window_start')
      .where('organization_id', '=', s.orgId)
      .where('window_start', '>=', new Date(window(1)))
      .where('window_start', '<', new Date(window(7)))
      .execute();
    // Not stored as empty: unknown, so never part of what is usual.
    expect(down).toEqual([]);
  });

  it('stores one detection and delivers one notice when a pass runs again after a crash', async () => {
    const s = await setup();
    await logs(s.projectId, 'api', HISTORY_FROM, window(1));
    await settle();
    const d = await detector(s, ['api']);
    const out = recorder();
    await passes(s, out.notify, 0, 2);
    const before = await db.selectFrom('service_volume_states').selectAll().where('detector_id', '=', d.id).executeTakeFirstOrThrow();
    const { runtime } = await db.selectFrom('detectors').select('runtime').where('id', '=', d.id).executeTakeFirstOrThrow();
    await passes(s, out.notify, 3, 3);
    // The crash: the detection is stored and the notice queued, the state was not saved.
    await db
      .updateTable('service_volume_states')
      .set({ judged_until: before.judged_until, episodes: JSON.stringify(before.episodes) })
      .where('detector_id', '=', d.id)
      .execute();
    await db.updateTable('detectors').set({ runtime: JSON.stringify(runtime) }).where('id', '=', d.id).execute();
    await passes(s, out.notify, 3, 3);

    expect(await detectionsOf(s.orgId)).toHaveLength(1);
    expect(out.sent).toHaveLength(2);
    expect(out.sent[1].key).toBe(out.sent[0].key);
    for (const notice of out.sent) await deliverVolumeNotice(notice);
    const told = await db.selectFrom('notifications').select('id').where('organization_id', '=', s.orgId).execute();
    expect(told).toHaveLength(1);
  });

  it('leaves the rest for the next pass when an organization has used its time', async () => {
    const s = await setup();
    for (const service of ['a', 'b']) await logs(s.projectId, service, HISTORY_FROM, window(1));
    await settle();
    await detector(s, ['a', 'b']);
    const out = recorder();

    await passes(s, out.notify, 0, 0, { budgetMs: 0 });
    expect(await statesOf(s.orgId)).toHaveLength(1);
    // The same window again: the detector is still due.
    await passes(s, out.notify, 0, 0, { budgetMs: 0 });
    expect(await statesOf(s.orgId)).toHaveLength(2);
  });

  it('judges the watched services before the new ones when time is short', async () => {
    const s = await setup();
    for (const service of ['a', 'b']) await logs(s.projectId, service, HISTORY_FROM, window(2));
    await settle();
    const d = await detector(s, ['a']);
    const out = recorder();
    await passes(s, out.notify, 0, 0);
    const config = d.config as { services: object[] };
    await db
      .updateTable('detectors')
      .set({ config: JSON.stringify({ ...config, services: [{ projectId: s.projectId, service: 'b' }, ...config.services] }) })
      .where('id', '=', d.id)
      .execute();

    await passes(s, out.notify, 1, 1, { budgetMs: 0 });
    const states = await statesOf(s.orgId);
    expect(states.map((r) => r.service)).toEqual(['a']);
    expect(states[0].judged_until).toEqual(new Date(window(1)));
  });

  it('does not call services silent together over when it ran out of time', async () => {
    const s = await setup();
    const services = ['a', 'b', 'c', 'd'];
    for (const service of services) await logs(s.projectId, service, HISTORY_FROM, window(1));
    await logs(s.projectId, 'd', window(1), window(12));
    await settle();
    await detector(s, services);
    const out = recorder();

    await passes(s, out.notify, 0, 5);
    await passes(s, out.notify, 6, 8, { budgetMs: 0 });
    expect(out.sent.map((n) => [n.action, n.title])).toEqual([['trigger', '3 services stopped writing together']]);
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

describe('the sign that logs could arrive', () => {
  const at = (minute: number) => Date.parse('2026-11-02T10:00:00Z') + minute * MINUTE;
  const beats = (...minutes: number[]) => minutes.reduce<Alive>((a, m) => withBeat(a, at(m)), { since: null, ranges: [] });
  const minutes = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

  it('grows with each beat and leaves a hole when they stop', () => {
    const alive = beats(...minutes(1, 15), ...minutes(40, 45));
    expect(alive.ranges).toEqual([
      [at(0), at(15)],
      [at(39), at(45)],
    ]);
    expect(isKnown(alive, at(0), at(0))).toBe(true);
    expect(isKnown(alive, at(15), at(0))).toBe(false);
    expect(isKnown(alive, at(30), at(0))).toBe(false);
  });

  it('takes history older than the signs and the watch as it is, and nothing later without one', () => {
    const alive = beats(...minutes(1, 15));
    expect(isKnown(alive, at(-60), at(0))).toBe(true);
    expect(isKnown({ since: null, ranges: [] }, at(-15), at(0))).toBe(true);
    expect(isKnown({ since: null, ranges: [] }, at(0), at(0))).toBe(false);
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

  it('says when it last ran and when logs could last be received', async () => {
    const s = await setup();
    const owner = await client(s.user.id);
    const created = await owner('POST', URL, {
      organizationId: s.orgId,
      type: 'log_volume',
      name: 'Volume',
      config: { services: [{ projectId: s.projectId, service: 'api' }] },
    });
    const status = async () =>
      (await owner('GET', `${URL}/${created.body.detector.id}/services?organizationId=${s.orgId}`)).body;
    expect(await status()).toMatchObject({ lastPassAt: null, lastReceivingAt: null });

    const received = new Date(Date.now() - MINUTE);
    const ran = new Date();
    await beat(received);
    await runVolumePass({ now: ran, organizationIds: [s.orgId] });
    expect(await status()).toMatchObject({
      lastPassAt: ran.toISOString(),
      lastReceivingAt: received.toISOString(),
    });
  });

  it('allows only so many detectors to an organization', async () => {
    const s = await setup();
    const owner = await client(s.user.id);
    for (let i = 0; i < 20; i++) await detector(s, ['api'], { name: `d${i}` });
    const refused = await owner('POST', URL, {
      organizationId: s.orgId,
      type: 'log_volume',
      name: 'One more',
      config: { services: [{ projectId: s.projectId, service: 'api' }] },
    });
    expect(refused.status).toBe(409);
  });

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

    const twice = await Promise.all(
      [1, 2].map(() => owner('POST', `${URL}/preview`, { organizationId: s.orgId, type: 'log_volume', config })),
    );
    expect(twice.map((r) => r.status).sort()).toEqual([200, 409]);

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
