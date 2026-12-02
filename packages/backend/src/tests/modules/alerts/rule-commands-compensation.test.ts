import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createAlertRuleChecked } from '../../../modules/alerts/rule-commands.js';
import { alertsService } from '../../../modules/alerts/service.js';
import { notificationChannelsService } from '../../../modules/notification-channels/index.js';
import { createTestContext } from '../../helpers/factories.js';
import { truncateAllTables } from '../../helpers/index.js';

describe('createAlertRuleChecked compensation', () => {
  beforeEach(async () => {
    await truncateAllTables();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setup() {
    const ctx = await createTestContext();
    const channel = await notificationChannelsService.createChannel(ctx.organization.id, {
      name: 'Mail',
      type: 'email',
      config: { recipients: ['ops@example.com'] },
    });
    vi.spyOn(notificationChannelsService, 'setAlertRuleChannels').mockRejectedValue(new Error('link failed'));
    return { ctx, channel };
  }

  const input = (organizationId: string, projectId: string, channelId: string) => ({
    organizationId,
    projectId,
    name: 'Rule',
    enabled: true,
    level: ['error' as const],
    threshold: 1,
    timeWindow: 5,
    channelIds: [channelId],
  });

  it('removes the rule when linking its channels fails', async () => {
    const { ctx, channel } = await setup();
    await expect(
      createAlertRuleChecked(input(ctx.organization.id, ctx.project.id, channel.id) as never),
    ).rejects.toThrow('link failed');
    expect(await alertsService.countAlertRules(ctx.organization.id)).toBe(0);
  });

  it('logs when the compensation delete itself fails, and still throws the original error', async () => {
    const { ctx, channel } = await setup();
    vi.spyOn(alertsService, 'deleteAlertRule').mockRejectedValue(new Error('delete failed'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(
      createAlertRuleChecked(input(ctx.organization.id, ctx.project.id, channel.id) as never),
    ).rejects.toThrow('link failed');
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining('compensation delete'),
      expect.any(String),
      expect.objectContaining({ message: 'delete failed' }),
    );
  });
});
