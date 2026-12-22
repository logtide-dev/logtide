import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../database/index.js';
import { getChannelUsage } from '../../../modules/notification-channels/usage.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { webhookDeliveryService } from '../../../modules/webhooks/service.js';
import { createTestContext, createTestAlertRule } from '../../helpers/factories.js';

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

  it('never shows another organization', async () => {
    const theirs = await channel(other.organization.id, 't');
    const d = await delivery(other.organization.id, theirs.id);
    await webhookDeliveryService.markDelivered(d.id);
    const mine = await channel(ctx.organization.id, 'm');

    const usage = await getChannelUsage(ctx.organization.id);

    expect(Object.keys(usage)).toEqual([mine.id]);
  });
});
