/** A Wazuh alert through the receiver job: a log, a rule, a detection, an incident. */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { receiversService } from '../../../modules/receivers/service.js';
import { CAMPAIGN_ENTITIES } from '../../../modules/siem/grouping/thresholds.js';
import { sigmaExceptionsService } from '../../../modules/sigma/exceptions-service.js';
import { incidentNotificationQueue } from '../../../queue/jobs/incident-notification.js';
import { processReceiverEvent, sweepReceiverEvents } from '../../../queue/jobs/receiver-event.js';
import { createTestContext } from '../../helpers/factories.js';

const alerts = JSON.parse(
  readFileSync(new URL('../../fixtures/wazuh/alerts-4.14.json', import.meta.url), 'utf8')
) as Record<string, Record<string, unknown>>;

async function setup(minLevel: number | null = null) {
  vi.spyOn(incidentNotificationQueue, 'add').mockResolvedValue({} as never);
  const ctx = await createTestContext();
  const { id } = await receiversService.createReceiver({
    projectId: ctx.project.id,
    name: 'wazuh',
    adapterType: 'wazuh',
    minLevel,
  });
  const record = (payload: Record<string, unknown>) => receiversService.recordEvent(id, payload);
  const incidents = () => db.selectFrom('incidents').selectAll().where('organization_id', '=', ctx.organization.id).execute();
  const send = async (payload: Record<string, unknown>) => {
    const eventId = await record(payload);
    const run = () => processReceiverEvent({ id: 'j', name: 'process', data: { eventId } } as never);
    await run();
    return { eventId, run };
  };
  const detections = () =>
    db.selectFrom('detection_events').selectAll().where('organization_id', '=', ctx.organization.id).execute();
  const rules = () => db.selectFrom('external_rules').selectAll().where('organization_id', '=', ctx.organization.id).execute();
  return { ...ctx, receiverId: id, record, send, detections, rules, incidents };
}

describe('wazuh alerts through a receiver', () => {
  afterEach(() => vi.restoreAllMocks());

  it('store a detection of the rule of the receiver, once however often the event runs', async () => {
    const s = await setup();
    const { eventId, run } = await s.send(alerts['5763']);
    await run();
    // As after a crash between the detections and the outcome of the event.
    await db.updateTable('receiver_events').set({ status: 'pending', error: null }).where('id', '=', eventId).execute();
    await run();
    const [rule, ...otherRules] = await s.rules();
    expect(otherRules).toEqual([]);
    expect(rule).toMatchObject({ external_id: '5763', receiver_id: s.receiverId, severity: 'medium' });
    const detections = await s.detections();
    expect(detections).toHaveLength(1);
    expect(detections[0]).toMatchObject({
      external_rule_id: rule.id,
      sigma_rule_id: null,
      project_id: s.project.id,
      service: 'wazuh',
      primary_entity_type: 'ip',
      primary_entity_value: '203.0.113.11',
    });
  });

  it('store an alert the integration posts twice once, its log too', async () => {
    const s = await setup();
    await s.send(alerts['5763']);
    await s.send(alerts['5763']);
    expect(await s.detections()).toHaveLength(1);
    const logs = await reservoir.query({ projectId: s.project.id, from: new Date(0), to: new Date(Date.now() + 60_000) });
    expect(logs.logs).toHaveLength(1);
    // Another alert of the same rule is another alert.
    await s.send({ ...alerts['5763'], id: 'other.1' });
    expect(await s.detections()).toHaveLength(2);
  });

  it('leave a copy processed alongside for later, with a note of its own', async () => {
    const s = await setup();
    const [first, second] = [await s.record(alerts['5763']), await s.record(alerts['5763'])];
    const run = (eventId: string) => processReceiverEvent({ id: 'j', name: 'process', data: { eventId } } as never);
    await run(second);
    expect(await receiversService.getEventWithReceiver(second)).toMatchObject({
      status: 'pending',
      error: expect.stringContaining('another copy of this alert'),
    });
    await run(first);
    await sweepReceiverEvents(Date.now() + 5 * 60_000);
    expect(await receiversService.getEventWithReceiver(second)).toMatchObject({ status: 'processed' });
    expect(await s.detections()).toHaveLength(1);
    const logs = await reservoir.query({ projectId: s.project.id, from: new Date(0), to: new Date(Date.now() + 60_000) });
    expect(logs.logs).toHaveLength(1);
  });

  it('store two copies that drain together once', async () => {
    const s = await setup();
    const ids = [await s.record(alerts['5763']), await s.record(alerts['5763'])];
    await sweepReceiverEvents(Date.now() + 5 * 60_000);
    expect(await s.detections()).toHaveLength(1);
    for (const id of ids) expect(await receiversService.getEventWithReceiver(id)).toMatchObject({ status: 'processed' });
  });

  it('open no incident for a package update, however many files and machines', async () => {
    const s = await setup();
    const changed = alerts['550'] as { syscheck: object };
    // More machines than it takes for a campaign, more files than for one machine.
    for (let host = 0; host < CAMPAIGN_ENTITIES + 3; host++) {
      for (let file = 0; file < 6; file++) {
        await s.send({
          ...changed,
          id: `${host}.${file}`,
          agent: { id: `0${host + 10}`, name: `web-${host}` },
          syscheck: { ...changed.syscheck, path: `/usr/bin/f${file}` },
        });
      }
    }
    expect(await s.detections()).toHaveLength((CAMPAIGN_ENTITIES + 3) * 6);
    expect(await s.incidents()).toEqual([]);
  });

  it('keep an alert under the level of the receiver, or an assessment result, as a log only', async () => {
    const s = await setup(11);
    await s.send(alerts['5763']);
    expect(await s.detections()).toEqual([]);
    const all = await setup(0);
    await all.send(alerts['19007']);
    expect(await all.detections()).toEqual([]);
    expect(await all.rules()).toEqual([]);
  });

  it('are taken by an exception of their rule', async () => {
    const s = await setup();
    await s.send(alerts['5763']);
    const [rule] = await s.rules();
    await sigmaExceptionsService.create({
      organizationId: s.organization.id,
      ruleId: rule.id,
      conditions: [{ field: 'entity.ip', operator: 'equals', values: ['203.0.113.11'] }],
      userId: s.user.id,
    });
    await s.send(alerts['5763']);
    expect(await s.detections()).toHaveLength(1);
  });
});
