/**
 * Turns a stored message into the request of its channel. The channel, and so
 * its secret, is read and decrypted here, at the moment of sending.
 */
import { deliverOnce } from '../webhooks/dispatcher.js';
import type { ChannelMessage, DeliverOnceResult, MessagingKind } from '../webhooks/types.js';
import { notificationChannelsService } from './service.js';
import { openConfig, secretValues } from './channel-secrets.js';
import { messagingProviders } from './providers/messaging.js';

export const RECONNECT_MESSAGE =
  'Reconnect: the stored secret cannot be read with the current encryption key. Edit the destination and enter it again.';

export interface RenderContext {
  organizationId: string;
  channelId?: string;
  ruleId?: string;
  eventType: string;
}

/** One attempt with a config whose secrets are already in clear (also the Test button). */
export async function sendMessage(
  kind: MessagingKind,
  channelConfig: unknown,
  message: ChannelMessage,
  context: RenderContext
): Promise<DeliverOnceResult> {
  const provider = messagingProviders[kind];
  if (!provider) return failed(`Unsupported destination type: ${kind}`);

  // The action and the key pair a trigger with its resolution: they stay as they were.
  const build = (body: unknown) =>
    provider.buildRequest(channelConfig, {
      ...(body as ChannelMessage),
      action: message.action,
      dedupKey: message.dedupKey,
    });

  let origin: string;
  try {
    origin = new URL(build(message).url).origin;
  } catch {
    // The error could quote the config, so it is not passed on.
    return failed('Invalid destination configuration');
  }

  return deliverOnce({
    // What hooks and logs see: never the path, headers or body of the real request.
    url: origin,
    body: { ...message },
    organizationId: context.organizationId,
    eventType: context.eventType,
    channelId: context.channelId,
    ruleId: context.ruleId,
    wire: {
      build,
      secrets: secretValues(kind, channelConfig),
      explainError: provider.explainError,
      retryDelayMs: provider.retryDelayMs,
      retryable: provider.retryable,
    },
  });
}

/** Read the channel of a queued delivery and send. A missing or unreadable channel is final. */
export async function sendStoredMessage(
  render: { kind: MessagingKind; message: ChannelMessage },
  context: RenderContext
): Promise<DeliverOnceResult & { notSent?: boolean }> {
  let channel;
  try {
    channel = context.channelId
      ? await notificationChannelsService.getChannel(context.channelId, context.organizationId)
      : null;
  } catch {
    // A database error says nothing about the channel: try again later.
    return { ...failed('Could not read the destination'), retryable: true };
  }
  if (!channel || (channel.type as string) !== render.kind) {
    return { ...failed('The destination no longer exists'), notSent: true };
  }
  if (!channel.enabled) return { ...failed('The destination is disabled'), notSent: true };

  const opened = openConfig(render.kind, channel.config, {
    organizationId: context.organizationId,
    rowId: channel.id,
  });
  if (!opened.ok) return { ...failed(RECONNECT_MESSAGE), notSent: true };

  return sendMessage(render.kind, opened.config, render.message, context);
}

function failed(error: string): DeliverOnceResult {
  return { success: false, durationMs: 0, error, retryable: false };
}
