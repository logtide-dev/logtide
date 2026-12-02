import type { NotificationChannel } from '@logtide/shared';

// Built field by field from the raw channel: config (webhook URLs and headers,
// routing keys, email recipients) and description never reach the agent.

export interface McpChannelView {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
}

export function toChannelView(channel: NotificationChannel): McpChannelView {
  return { id: channel.id, name: channel.name, type: channel.type, enabled: channel.enabled };
}
