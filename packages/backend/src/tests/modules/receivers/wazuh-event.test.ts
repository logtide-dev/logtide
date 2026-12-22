/** A Wazuh alert through the receiver job: a log, a rule, a detection, an incident. */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../database/index.js';
import { receiversService } from '../../../modules/receivers/service.js';
import { sigmaExceptionsService } from '../../../modules/sigma/exceptions-service.js';
import { incidentNotificationQueue } from '../../../queue/jobs/incident-notification.js';
import { processReceiverEvent } from '../../../queue/jobs/receiver-event.js';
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
  const send = async (payload: Record<string, unknown>) => {
    const eventId = await receiversService.recordEvent(id, payload);
    const run = () => processReceiverEvent({ id: 'j', name: 'process', data: { eventId } } as never);
    await run();
    return { eventId, run };
  };
  const detections = () =>
    db.selectFrom('detection_events').selectAll().where('organization_id', '=', ctx.organization.id).execute();
  const rules = () => db.selectFrom('external_rules').selectAll().where('organization_id', '=', ctx.organization.id).execute();
  return { ...ctx, receiverId: id, send, detections, rules };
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
