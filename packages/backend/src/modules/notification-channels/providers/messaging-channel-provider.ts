/** The Test button and direct sends of the channels rendered at send time. */
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ChannelConfig, NotificationContext, DeliveryResult } from './interface.js';
import type { NotificationProvider } from './interface.js';
import type { ChannelMessage, MessagingKind } from '../../webhooks/types.js';
import { sendMessage } from '../render.js';
import { messagingProviders } from './messaging.js';

/**
 * Jira Service Management accepts a request before processing it: a close sent
 * at once could arrive ahead of the alert it closes.
 */
export const jsmTestTiming = { closeAfterMs: 3000 };

export class MessagingChannelProvider implements NotificationProvider {
  constructor(readonly type: MessagingKind) {}

  validateConfig(config: unknown): config is ChannelConfig {
    return typeof config === 'object' && config !== null && messagingProviders[this.type].isValid(config);
  }

  async send(context: NotificationContext, config: ChannelConfig): Promise<DeliveryResult> {
    if (!this.validateConfig(config)) return { success: false, error: 'Invalid configuration' };
    const digest = createHash('sha256').update(context.title ?? '').digest('hex').slice(0, 16);
    return this.deliver(context.organizationId, context.channelId, config, {
      title: context.title,
      body: context.message,
      severity: context.severity,
      link: context.link,
      action: 'trigger',
      dedupKey: `logtide:${context.eventType}:${digest}`,
    });
  }

  async test(config: ChannelConfig, organizationId: string): Promise<DeliveryResult> {
    if (!this.validateConfig(config)) return { success: false, error: 'Invalid configuration' };
    const message: ChannelMessage = {
      title: 'LogTide test notification',
      body: 'This is a test notification from LogTide to verify this destination.',
      severity: 'informational',
      action: 'trigger',
      dedupKey: `logtide-test-${randomUUID()}`,
    };
    const sent = await this.deliver(organizationId, undefined, config, message);
    if (!sent.success || this.type !== 'jsm') return sent;

    // Close it again so the test never leaves an open alert behind.
    await sleep(jsmTestTiming.closeAfterMs);
    const closed = await this.deliver(organizationId, undefined, config, { ...message, action: 'resolve' });
    return closed.success
      ? sent
      : { success: false, error: `Test alert created but not closed: ${closed.error}` };
  }

  private async deliver(
    organizationId: string,
    channelId: string | undefined,
    config: ChannelConfig,
    message: ChannelMessage
  ): Promise<DeliveryResult> {
    const result = await sendMessage(this.type, config, message, {
      organizationId,
      channelId,
      eventType: 'channel.notification',
    });
    return result.success
      ? { success: true, metadata: { statusCode: result.statusCode } }
      : { success: false, error: result.error };
  }
}
