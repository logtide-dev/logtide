/**
 * Addresses set directly on Sigma rules, by an import, a synchronization or a
 * pack of an earlier version. They were stored and shown, and never called. New
 * ones are not taken; the stored ones can be made a notification channel, which
 * somebody has to ask for: an update must not start calling old addresses.
 */

import { context } from '@logtide/shared/context';
import { db } from '../../database/connection.js';
import { assertWithinLimit, withLimitLock } from '../../capabilities/index.js';
import { notificationChannelsService } from '../notification-channels/service.js';
import { OverrideError } from './override-service.js';
import { classifySource } from './yaml.js';

export const WEBHOOK_IGNORED =
  'webhookUrl is ignored: an address set directly on a rule is never called. Create a notification destination and pass its id in channelIds.';

/** What to tell a client that still sends the field. */
export function ignoredWebhookWarnings(webhookUrl: unknown): string[] {
  return webhookUrl === undefined || webhookUrl === null || webhookUrl === '' ? [] : [WEBHOOK_IGNORED];
}

export async function countSameAddress(ruleId: string, organizationId: string, address: string | null): Promise<number> {
  if (!address) return 0;
  const row = await db
    .selectFrom('sigma_rules')
    .select((eb) => eb.fn.countAll().as('count'))
    .where('organization_id', '=', organizationId)
    .where('webhook_url', '=', address)
    .where('id', '!=', ruleId)
    .executeTakeFirst();
  return Number(row?.count ?? 0);
}

/** The enabled webhook channel with this address, or a new one within the limit of the plan. */
async function channelFor(address: string, organizationId: string, userId: string) {
  const find = async () =>
    (await notificationChannelsService.getChannels(organizationId, { enabledOnly: true, type: 'webhook' })).find(
      (c) => (c.config as { url?: string }).url === address
    );
  return withLimitLock(organizationId, 'notifications.max_channels', async () => {
    const existing = await find();
    if (existing) return { channel: existing, created: false };
    await context.runAsSystem('channels:create-limit-check', () =>
      context.with({ organizationId }, async () => {
        await assertWithinLimit('notifications.max_channels', await notificationChannelsService.countChannels(organizationId));
      })
    );
    let host: string;
    try {
      host = new URL(address).host;
    } catch {
      throw new OverrideError('The stored address is not a valid URL. Create a destination by hand.');
    }
    try {
      const channel = await notificationChannelsService.createChannel(
        organizationId,
        { name: `Webhook ${host}`.slice(0, 255), type: 'webhook', config: { url: address }, description: 'From the address of a detection rule' },
        userId
      );
      return { channel, created: true };
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Invalid configuration')) {
        throw new OverrideError('The stored address cannot be used for a destination. Create one by hand.');
      }
      throw error;
    }
  });
}

/**
 * Makes a channel of the address of a rule and links it. A rule keeps the
 * channels it notifies now, also when those are the defaults of the
 * organization: with a channel of its own a rule no longer uses them.
 */
export async function makeChannelOfAddress(
  ruleId: string,
  organizationId: string,
  userId: string,
  options: { sameAddress?: boolean } = {}
): Promise<{ channel: { id: string; name: string }; created: boolean; ruleIds: string[] }> {
  const rule = await db
    .selectFrom('sigma_rules')
    .select(['id', 'webhook_url'])
    .where('id', '=', ruleId)
    .where('organization_id', '=', organizationId)
    .executeTakeFirst();
  if (!rule) throw new OverrideError('Sigma rule not found', 404);
  const address = rule.webhook_url;
  if (!address) throw new OverrideError('This rule has no webhook address', 409);

  const { channel, created } = await channelFor(address, organizationId, userId);
  const defaults = (await notificationChannelsService.getOrganizationDefaults(organizationId, 'sigma'))
    .filter((c) => c.enabled)
    .map((c) => c.id);

  const ruleIds = await db.transaction().execute(async (trx) => {
    let query = trx
      .selectFrom('sigma_rules')
      .select(['id', 'sigma_id', 'sigmahq_path', 'repository_id'])
      .where('organization_id', '=', organizationId)
      .where('webhook_url', '=', address);
    if (!options.sameAddress) query = query.where('id', '=', ruleId);
    const rules = await query.orderBy('id').forUpdate().execute();
    if (rules.length === 0) return [];
    const ids = rules.map((r) => r.id);

    const links = await trx
      .selectFrom('sigma_rule_channels')
      .innerJoin('notification_channels', 'notification_channels.id', 'sigma_rule_channels.channel_id')
      .select(['sigma_rule_channels.sigma_rule_id', 'notification_channels.id', 'notification_channels.enabled'])
      .where('notification_channels.organization_id', '=', organizationId)
      .where('sigma_rule_channels.sigma_rule_id', 'in', ids)
      .execute();
    const enabled = new Set(
      (await notificationChannelsService.getChannels(organizationId, { enabledOnly: true })).map((c) => c.id)
    );
    const tuned = new Map(
      (
        await trx
          .selectFrom('sigma_rule_overrides')
          .select(['sigma_rule_id', 'channel_ids'])
          .where('organization_id', '=', organizationId)
          .where('sigma_rule_id', 'in', ids)
          .execute()
      ).map((o) => [o.sigma_rule_id, o.channel_ids])
    );

    const now = new Date();
    for (const r of rules) {
      const own = tuned.get(r.id) ?? links.filter((l) => l.sigma_rule_id === r.id).map((l) => l.id);
      const usesDefaults = !own.some((id) => enabled.has(id));
      const channelIds = [...new Set([...own, ...(usesDefaults ? defaults : []), channel.id])];
      if (classifySource(r) === 'custom') {
        await trx
          .insertInto('sigma_rule_channels')
          .values(channelIds.map((channel_id) => ({ sigma_rule_id: r.id, channel_id })))
          .onConflict((oc) => oc.doNothing())
          .execute();
      } else {
        const stored = { channel_ids: channelIds, updated_by: userId, updated_at: now };
        await trx
          .insertInto('sigma_rule_overrides')
          .values({ sigma_rule_id: r.id, organization_id: organizationId, ...stored })
          .onConflict((oc) =>
            oc.column('sigma_rule_id').doUpdateSet(stored).where('sigma_rule_overrides.organization_id', '=', organizationId)
          )
          .execute();
      }
    }
    await trx
      .updateTable('sigma_rules')
      .set({ webhook_url: null })
      .where('organization_id', '=', organizationId)
      .where('id', 'in', ids)
      .execute();
    return ids;
  });
  return { channel: { id: channel.id, name: channel.name }, created, ruleIds };
}

/** The address as shown to who may not change the rule: its host, without what can hold a secret. */
export function hostOnly(address: string | null): string | null {
  if (!address) return address;
  try {
    return `${new URL(address).origin}/…`;
  } catch {
    return '…';
  }
}
