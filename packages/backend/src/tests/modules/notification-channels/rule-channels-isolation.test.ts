import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../database/index.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { createTestAlertRule, createTestContext } from '../../helpers/factories.js';
import { truncateAllTables } from '../../helpers/index.js';

describe('getChannelsForAlertRules organization scoping', () => {
  beforeEach(async () => {
    await truncateAllTables();
  });

  async function channel(organizationId: string, name: string) {
    return notificationChannelsService.createChannel(organizationId, {
      name,
      type: 'email',
      config: { recipients: ['ops@example.com'] },
    });
  }

  it('returns the channels of a rule of the same organization', async () => {
    const a = await createTestContext();
    const rule = await createTestAlertRule({ organizationId: a.organization.id, projectId: a.project.id });
    const c = await channel(a.organization.id, 'Mine');
    await notificationChannelsService.setAlertRuleChannels(rule.id, [c.id], a.organization.id);
    const found = await notificationChannelsService.getChannelsForAlertRules([rule.id], a.organization.id);
    expect(found.get(rule.id)?.map((x) => x.id)).toEqual([c.id]);
  });

  it('returns nothing for a rule id of another organization', async () => {
    const a = await createTestContext();
    const b = await createTestContext();
    const ruleB = await createTestAlertRule({ organizationId: b.organization.id, projectId: b.project.id });
    const channelB = await channel(b.organization.id, 'Theirs');
    await notificationChannelsService.setAlertRuleChannels(ruleB.id, [channelB.id], b.organization.id);

    const found = await notificationChannelsService.getChannelsForAlertRules([ruleB.id], a.organization.id);
    expect(found.size).toBe(0);
  });

  it('returns nothing for a channel of another organization linked to a rule of this one', async () => {
    const a = await createTestContext();
    const b = await createTestContext();
    const ruleA = await createTestAlertRule({ organizationId: a.organization.id, projectId: a.project.id });
    const channelB = await channel(b.organization.id, 'Theirs');
    // setAlertRuleChannels refuses this, so the link is written directly.
    await db.insertInto('alert_rule_channels').values({ alert_rule_id: ruleA.id, channel_id: channelB.id } as never).execute();

    const found = await notificationChannelsService.getChannelsForAlertRules([ruleA.id], a.organization.id);
    expect(found.get(ruleA.id) ?? []).toEqual([]);
    expect(JSON.stringify([...found])).not.toContain(channelB.id);
  });
});
