import { notificationChannelsService } from '../notification-channels/service.js';
import { buildWebhookRequestSettings } from '../notification-channels/webhook-request.js';
import type { WebhookChannelConfig } from '@logtide/shared';
import { webhookDeliveryService, type DeliveryRow } from './service.js';

export type ResendCheck =
  | { blocked: string }
  /** `fresh` replaces what the stored request took from its destination. */
  | { blocked?: undefined; fresh?: Record<string, unknown> };

interface Metadata {
  channelId?: unknown;
  payload?: { routing_key?: string; dedup_key?: string };
  render?: { kind: string; message: { dedupKey: string } };
}

/**
 * Whether a delivery may be sent again, and with what. A rendered message reads
 * its destination when sent; a stored request does not, so it is checked here
 * against the destination as it is today.
 */
export async function checkResend(delivery: DeliveryRow): Promise<ResendCheck> {
  const meta = (delivery.metadata ?? {}) as Metadata;
  if (typeof meta.channelId !== 'string') return {};

  const channel = await notificationChannelsService.getChannel(meta.channelId, delivery.organization_id);
  if (!channel) return { blocked: 'The destination no longer exists' };
  if (!channel.enabled) return { blocked: 'The destination is disabled' };

  // On-call services act on a message: an old one can page again or close a live incident.
  const alertKey = meta.payload?.routing_key
    ? meta.payload.dedup_key
    : meta.render?.kind === 'jsm'
      ? meta.render.message.dedupKey
      : undefined;
  if (alertKey && (await webhookDeliveryService.hasNewerForAlert(delivery, alertKey))) {
    return {
      blocked:
        'A newer message about this alert was sent to this destination. Sending this one again could page for a recovered alert or close a live incident.',
    };
  }

  if (!meta.payload) return {};
  const config = channel.config as WebhookChannelConfig & { routingKey?: string };
  const changed =
    (channel.type === 'webhook' && config.url !== delivery.url) ||
    (channel.type === 'pagerduty' && config.routingKey !== meta.payload.routing_key);
  if (changed) return { blocked: 'The destination has changed since this was sent' };
  if (channel.type !== 'webhook') return {};

  // Credentials may have been rotated since: send the ones the destination has now.
  const request = buildWebhookRequestSettings(channel.id, config);
  return { fresh: { headers: request.headers, method: request.method ?? null } };
}
