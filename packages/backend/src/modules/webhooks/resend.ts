import { notificationChannelsService } from '../notification-channels/service.js';
import type { DeliveryRow } from './service.js';

/**
 * Why a delivery must not be sent again, null when it may. A rendered message
 * reads its destination when sent; a stored request does not, so it is checked
 * here against the destination as it is today.
 */
export async function resendBlocker(delivery: DeliveryRow): Promise<string | null> {
  const meta = (delivery.metadata ?? {}) as { channelId?: unknown; payload?: Record<string, unknown> };
  if (typeof meta.channelId !== 'string') return null;

  const channel = await notificationChannelsService.getChannel(meta.channelId, delivery.organization_id);
  if (!channel) return 'The destination no longer exists';
  if (!channel.enabled) return 'The destination is disabled';

  if (meta.payload) {
    const config = channel.config as { url?: string; routingKey?: string };
    const changed =
      (channel.type === 'webhook' && config.url !== delivery.url) ||
      (channel.type === 'pagerduty' && config.routingKey !== meta.payload.routing_key);
    if (changed) return 'The destination has changed since this was sent';
  }

  return null;
}
