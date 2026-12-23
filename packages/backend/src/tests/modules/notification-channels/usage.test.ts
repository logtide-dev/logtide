import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../database/index.js';
import { sql } from 'kysely';
import { getChannelUsage, historyQuery } from '../../../modules/notification-channels/usage.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { webhookDeliveryService } from '../../../modules/webhooks/service.js';
import { createTestContext, createTestAlertRule } from '../../helpers/factories.js';
import { instrumentTransport, resetEmailStatusThrottle, type DestinationTag } from '../../../lib/email-status.js';
import { destinationTag } from '../../../modules/notification-channels/resolver.js';
import { settingsService } from '../../../modules/settings/service.js';

describe('destination usage', () => {
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  let other: Awaited<ReturnType<typeof createTestContext>>;

  const channel = (organizationId: string, name: string) =>
    notificationChannelsService.createChannel(organizationId, {
      name,
      type: 'webhook',
      config: { url: `https://hooks.example.com/services/${name}SECRETSECRETSECRET` },
    });

  const delivery = (organizationId: string, channelId: string) =>
    webhookDeliveryService.createDelivery({
      organizationId,
      eventType: 'alert',
      eventId: `e-${Math.random()}`,
      url: 'https://hooks.example.com/x',
      maxAttempts: 3,
      metadata: { channelId },
    });

  const sigmaRule = (organizationId: string, title: string) =>
    db
      .insertInto('sigma_rules')
      .values({ organization_id: organizationId, title, logsource: {}, detection: {} })
      .returning('id')
      .executeTakeFirstOrThrow();

  const detector = (
    organizationId: string,
    name: string,
    channelIds: string[],
    type: 'log_volume' | 'impossible_travel' = 'log_volume',
    opensIncident = true
  ) =>
    db
      .insertInto('detectors')
      .values({ organization_id: organizationId, name, type, opens_incident: opensIncident, channel_ids: channelIds })
      .returning('id')
      .executeTakeFirstOrThrow();

  const override = (organizationId: string, ruleId: string, channelIds: string[] | null) =>
    db
      .insertInto('sigma_rule_overrides')
      .values({ sigma_rule_id: ruleId, organization_id: organizationId, channel_ids: channelIds })
      .execute();

  beforeEach(async () => {
    await db.deleteFrom('webhook_deliveries').execute();
    ctx = await createTestContext();
    other = await createTestContext();
  });

  it('lists the rules and defaults that use a destination, and what would be left', async () => {
    const a = await channel(ctx.organization.id, 'a');
    const b = await channel(ctx.organization.id, 'b');
    const alone = await createTestAlertRule({ organizationId: ctx.organization.id, name: 'alone' });
    const shared = await createTestAlertRule({ organizationId: ctx.organization.id, name: 'shared' });
    await notificationChannelsService.setAlertRuleChannels(alone.id, [a.id], ctx.organization.id);
    await notificationChannelsService.setAlertRuleChannels(shared.id, [a.id, b.id], ctx.organization.id);
    await notificationChannelsService.setOrganizationDefaults(ctx.organization.id, 'incident', [a.id]);

    const usage = await getChannelUsage(ctx.organization.id);

    expect(usage[a.id].rules).toEqual([
      { kind: 'alert_rule', id: alone.id, name: 'alone', otherDestinations: 0 },
      { kind: 'alert_rule', id: shared.id, name: 'shared', otherDestinations: 1 },
    ]);
    expect(usage[a.id].defaults).toEqual([{ eventType: 'incident', otherDestinations: 0 }]);
    expect(usage[b.id].rules).toHaveLength(1);
  });

  it('reports the last delivery and a newer error, without secrets', async () => {
    const a = await channel(ctx.organization.id, 'a');
    const ok = await delivery(ctx.organization.id, a.id);
    await webhookDeliveryService.markDelivered(ok.id);
    const bad = await delivery(ctx.organization.id, a.id);
    await webhookDeliveryService.markDead(bad.id, 1, 'HTTP 404 from https://hooks.example.com/services/SECRET');
    const replaced = await delivery(ctx.organization.id, a.id);
    await webhookDeliveryService.markDead(replaced.id, 1, 'superseded by resolve');

    const usage = await getChannelUsage(ctx.organization.id);

    expect(usage[a.id].lastDeliveredAt).toBeInstanceOf(Date);
    expect(usage[a.id].lastError?.message).toBe('HTTP 404 from https://hooks.example.com/...');
  });

  it('drops an error older than the last success', async () => {
    const a = await channel(ctx.organization.id, 'a');
    const bad = await delivery(ctx.organization.id, a.id);
    await webhookDeliveryService.markDead(bad.id, 1, 'HTTP 500');
    const ok = await delivery(ctx.organization.id, a.id);
    await webhookDeliveryService.markDelivered(ok.id);

    expect((await getChannelUsage(ctx.organization.id))[a.id].lastError).toBeNull();
  });

  it('lists the projects that send their health notifications there', async () => {
    const a = await channel(ctx.organization.id, 'a');
    await db
      .insertInto('project_notification_settings')
      .values({ organization_id: ctx.organization.id, project_id: ctx.project.id, health_channel_ids: [a.id] })
      .execute();

    const usage = await getChannelUsage(ctx.organization.id);

    expect(usage[a.id].rules).toEqual([
      { kind: 'project_health', id: ctx.project.id, name: ctx.project.name, otherDestinations: 0 },
    ]);
  });

  it('takes the channels of a tuned Sigma rule from its override', async () => {
    const a = await channel(ctx.organization.id, 'a');
    const b = await channel(ctx.organization.id, 'b');
    const tuned = await sigmaRule(ctx.organization.id, 'tuned');
    const notesOnly = await sigmaRule(ctx.organization.id, 'notes only');
    await notificationChannelsService.setSigmaRuleChannels(tuned.id, [a.id], ctx.organization.id);
    await notificationChannelsService.setSigmaRuleChannels(notesOnly.id, [a.id], ctx.organization.id);
    await override(ctx.organization.id, tuned.id, [b.id]);
    await override(ctx.organization.id, notesOnly.id, null);

    const usage = await getChannelUsage(ctx.organization.id);

    expect(usage[a.id].rules).toEqual([{ kind: 'sigma_rule', id: notesOnly.id, name: 'notes only', otherDestinations: 0 }]);
    expect(usage[b.id].rules).toEqual([{ kind: 'sigma_rule', id: tuned.id, name: 'tuned', otherDestinations: 0 }]);
  });

  it('counts detectors, and says which would have nothing to fall back to', async () => {
    const a = await channel(ctx.organization.id, 'a');
    const b = await channel(ctx.organization.id, 'b');
    const volume = await detector(ctx.organization.id, 'volume', [a.id, b.id]);
    const travel = await detector(ctx.organization.id, 'travel', [a.id], 'impossible_travel', false);

    const usage = await getChannelUsage(ctx.organization.id);

    expect(usage[a.id].rules).toEqual([
      { kind: 'detector', id: travel.id, name: 'travel', otherDestinations: 0, noFallback: true },
      { kind: 'detector', id: volume.id, name: 'volume', otherDestinations: 1 },
    ]);
  });

  it('counts the open incidents that send their updates there', async () => {
    const a = await channel(ctx.organization.id, 'a');
    for (const status of ['open', 'resolved'] as const) {
      const incident = await db
        .insertInto('incidents')
        .values({ organization_id: ctx.organization.id, title: status, severity: 'high', status })
        .returning('id')
        .executeTakeFirstOrThrow();
      await notificationChannelsService.setIncidentChannels(incident.id, [a.id]);
    }

    expect((await getChannelUsage(ctx.organization.id))[a.id].openIncidents).toBe(1);
  });

  it('takes a deleted destination out of the lists of ids', async () => {
    const a = await channel(ctx.organization.id, 'a');
    const b = await channel(ctx.organization.id, 'b');
    const d = await detector(ctx.organization.id, 'd', [a.id, b.id]);
    const rule = await sigmaRule(ctx.organization.id, 'r');
    await override(ctx.organization.id, rule.id, [a.id]);

    expect(await notificationChannelsService.deleteChannel(a.id, other.organization.id)).toBe(false);
    expect(await notificationChannelsService.deleteChannel(a.id, ctx.organization.id)).toBe(true);

    const detectorRow = await db.selectFrom('detectors').select('channel_ids').where('id', '=', d.id).executeTakeFirstOrThrow();
    const overrideRow = await db
      .selectFrom('sigma_rule_overrides')
      .select('channel_ids')
      .where('sigma_rule_id', '=', rule.id)
      .executeTakeFirstOrThrow();
    expect(detectorRow.channel_ids).toEqual([b.id]);
    expect(overrideRow.channel_ids).toEqual([]);
  });

  it('keeps the last send and the last error of an email destination, without addresses', async () => {
    const mail = await notificationChannelsService.createChannel(ctx.organization.id, {
      name: 'mail',
      type: 'email',
      config: { recipients: ['Ops@example.com'] },
    });
    const sent: unknown[] = [];
    let refuse = false;
    const transport = instrumentTransport({
      sendMail: async (message: DestinationTag & { to: string }) => {
        sent.push(message);
        if (refuse) throw new Error('Message failed: 550 <ops@example.com> unknown');
      },
    });
    const send = () => transport.sendMail({ ...destinationTag([mail], ['ops@example.com']), to: 'ops@example.com' });
    const usageOfMail = async () => (await getChannelUsage(ctx.organization.id))[mail.id];
    resetEmailStatusThrottle();

    await send();
    await expect.poll(async () => (await usageOfMail()).lastDeliveredAt).not.toBeNull();
    expect(sent[0]).toEqual({ to: 'ops@example.com' });
    expect((await usageOfMail()).lastError).toBeNull();

    refuse = true;
    await expect(send()).rejects.toThrow();
    await expect.poll(async () => (await usageOfMail()).lastError?.message).toBe('Message failed: 550 <address> unknown');

    // Kept beside the instance's settings, never listed as one.
    expect(Object.keys(await settingsService.getAllValues()).filter((k) => k.startsWith('channel_email:'))).toEqual([]);
    expect((await getChannelUsage(other.organization.id))[mail.id]).toBeUndefined();

    await notificationChannelsService.deleteChannel(mail.id, ctx.organization.id);
    const left = await db.selectFrom('system_settings').select('key').where('key', '=', `channel_email:${mail.id}`).execute();
    expect(left).toEqual([]);
  });

  it('reads the history through the partial indexes, not the whole of it', async () => {
    const a = await channel(ctx.organization.id, 'a');
    await sql`
      INSERT INTO webhook_deliveries (organization_id, event_type, event_id, url, status, metadata)
      SELECT ${ctx.organization.id}, 'alert', 'e' || g, 'https://e.com', 'delivered',
             jsonb_build_object('channelId', ${a.id}::text)
      FROM generate_series(1, 5000) g
    `.execute(db);
    await sql`ANALYZE webhook_deliveries`.execute(db);

    const plan = await sql<Record<string, string>>`EXPLAIN ${historyQuery(ctx.organization.id)}`.execute(db);
    const text = plan.rows.map((row) => Object.values(row)[0]).join('\n');

    expect(text).toContain('idx_webhook_deliveries_channel_delivered');
    expect(text).toContain('idx_webhook_deliveries_channel_failed');
  });

  it('never shows another organization', async () => {
    const theirs = await channel(other.organization.id, 't');
    const d = await delivery(other.organization.id, theirs.id);
    await webhookDeliveryService.markDelivered(d.id);
    const mine = await channel(ctx.organization.id, 'm');

    const usage = await getChannelUsage(ctx.organization.id);

    expect(Object.keys(usage)).toEqual([mine.id]);
  });
});
