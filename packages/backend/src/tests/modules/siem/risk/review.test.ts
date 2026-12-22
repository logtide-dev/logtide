/**
 * The score beside rule grouping: what it must not swallow, what closing an
 * incident resets, what is kept of a user's name and what may leave LogTide.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../database/index.js';
import { incidentsService } from '../../../../modules/incidents/service.js';
import { flushNotices } from '../../../../modules/siem/grouping/notify.js';
import { notificationChannelsService } from '../../../../modules/notification-channels/service.js';
import { listEntities, forgetEntities, resetEntity } from '../../../../modules/siem/risk/entities.js';
import { cleanRiskData } from '../../../../modules/siem/risk/retention.js';
import { webhookDispatcher } from '../../../../modules/webhooks/index.js';
import { incidentNotificationQueue, processIncidentNotification } from '../../../../queue/jobs/incident-notification.js';
import { DAY, incidentsOf, invariants, quietConsole, setup, times, type Setup } from '../grouping/helpers.js';
import { batch, enable, riskIncidents, score } from './helpers.js';

const host = { metadata: { host: 'web-1' } };
const close = (s: Setup, id: string, status: 'resolved' | 'false_positive') =>
  incidentsService.update(id, s.orgId, { status }, s.user.id);

describe('risk score beside rule grouping', () => {
  beforeEach(() => {
    quietConsole();
    vi.spyOn(incidentNotificationQueue, 'add').mockResolvedValue({} as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it('a second attacker on a host with an open incident opens and tells as with the score off', async () => {
    const seen: unknown[] = [];
    for (const on of [false, true]) {
      const s = await setup();
      if (on) await enable(s);
      await batch(s, [{ rule: await s.rule('critical', 'Old'), ip: '81.2.69.10', ...host }]);
      const [first] = await incidentsOf(s.orgId);
      await incidentsService.update(first.id, s.orgId, { status: 'investigating' }, s.user.id);
      const brute = await s.rule('medium', 'Brute force');
      for (let i = 0; i < 30; i++) await batch(s, [{ rule: brute, ip: '81.2.70.99', ...host }]);
      expect(await invariants(s.orgId, 31)).toEqual([]);
      seen.push(
        (await incidentsOf(s.orgId)).map((i) => [i.title, i.detection_count, i.severity, i.pending_notice?.kind ?? null])
      );
    }
    expect(seen[0]).toHaveLength(2);
    expect(seen[1]).toEqual(seen[0]);
  });

  it.each(['resolved', 'false_positive'] as const)(
    'closing an incident as %s closes it for every entity in it',
    async (status) => {
      const s = await setup();
      await enable(s);
      const attacker = { ip: '81.2.69.10', ...host };
      await batch(s, [
        { rule: await s.rule('high'), ...attacker },
        { rule: await s.rule('high'), ...attacker },
        { rule: await s.rule('medium'), ...attacker },
      ]);
      expect((await score(s, 'host', 'web-1')).score).toBeGreaterThan(80);
      await close(s, (await incidentsOf(s.orgId))[0].id, status);
      expect((await score(s, 'host', 'web-1')).score).toBe(0);
      for (let i = 0; i < 3; i++) await batch(s, [{ rule: await s.rule('low'), ...host }]);
      expect(await riskIncidents(s.orgId)).toEqual([]);
      expect((await score(s, 'host', 'web-1')).score).toBe(18);
    }
  );

  it('forgets a reset, and the name in it, after 21 days', async () => {
    const s = await setup();
    const entity = { type: 'user' as const, value: 'mario' };
    await resetEntity({ organizationId: s.orgId, projectId: s.projectId, entity, reason: 'checked', userId: s.user.id });
    const rows = () => db.selectFrom('entity_risk_resets').select('id').where('organization_id', '=', s.orgId).execute();
    await cleanRiskData(new Date(Date.now() + 20 * DAY));
    expect(await rows()).toHaveLength(1);
    await cleanRiskData(new Date(Date.now() + 22 * DAY));
    expect(await rows()).toEqual([]);
  });

  it('says who a risk incident of a user is about only inside LogTide', async () => {
    const s = await setup();
    await enable(s, { users: true });
    const rules = [];
    for (let i = 0; i < 20; i++) rules.push(await s.rule('low'));
    await batch(s, times(20, (i) => ({ rule: rules[i], metadata: { user: 'mario' } })));
    const [incident] = await riskIncidents(s.orgId);
    expect(incident.title).toBe('High risk user: mario');
    await flushNotices(s.orgId);

    const channel = await notificationChannelsService.createChannel(s.orgId, {
      name: 'ops',
      type: 'webhook',
      config: { url: 'https://example.com/hook' },
    });
    await db.insertInto('incident_channels').values({ incident_id: incident.id, channel_id: channel.id }).execute();
    const sent = vi.spyOn(webhookDispatcher, 'enqueue').mockResolvedValue(undefined as never);
    const job = vi.mocked(incidentNotificationQueue.add).mock.calls.map((c) => c[1] as any).find((j) => j.incidentId === incident.id);
    await processIncidentNotification({ id: 'j', name: 'new-incident', data: job } as never);

    expect(sent).toHaveBeenCalled();
    const out = JSON.stringify(sent.mock.calls);
    expect(out).toContain('High risk user');
    expect(out).toContain(incident.id);
    expect(out).not.toContain('mario');
    const inApp = await db.selectFrom('notifications').select('title').where('organization_id', '=', s.orgId).execute();
    expect(inApp.map((n) => n.title)).toContain('High risk user: mario');
  });

  it('computes the list once a minute, until something changes it', async () => {
    const s = await setup();
    await enable(s);
    const list = () =>
      listEntities({ organizationId: s.orgId, types: ['host'], includeExcluded: false, limit: 10, offset: 0 });
    await batch(s, [{ rule: await s.rule('low'), ...host }]);
    const [first, second] = await Promise.all([list(), list()]);
    expect(first.entities[0].score).toBe(6);
    expect(second).toEqual(first);
    await batch(s, [{ rule: await s.rule('low'), ...host }]);
    expect((await list()).entities[0].score).toBe(6);
    forgetEntities(s.orgId);
    expect((await list()).entities[0].score).toBe(12);
  });
});
