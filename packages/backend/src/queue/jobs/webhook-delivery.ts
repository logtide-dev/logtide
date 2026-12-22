/**
 * Queued webhook delivery (#218). One attempt per job run; on a retryable
 * failure the job re-enqueues itself with the next backoff delay until
 * max_attempts, then the delivery goes to the DLQ (status='dead'). This manual
 * re-enqueue keeps retry behaviour identical on both queue backends.
 */
import type { IJob } from '../abstractions/types.js';
import { config } from '../../config/index.js';
import { createQueue } from '../connection.js';
import { deliverOnce } from '../../modules/webhooks/dispatcher.js';
import { WEBHOOK_DELIVERY_QUEUE, WEBHOOK_RENDERED_QUEUE } from '../../modules/webhooks/queues.js';
import { webhookDeliveryService } from '../../modules/webhooks/service.js';
import { OrgConcurrencyLimiter } from '../../modules/webhooks/concurrency.js';
import type {
  ChannelMessage,
  DeliverOnceResult,
  MessagingKind,
  WebhookDeliveryJobData,
} from '../../modules/webhooks/types.js';
import { sendStoredMessage } from '../../modules/notification-channels/render.js';
import {
  deliveryRefs,
  restrictDedupKey,
  restrictDelivery,
  type IncidentRefs,
} from '../../modules/incidents/outgoing.js';

export const BACKOFF_SCHEDULE_MS = [1_000, 5_000, 25_000, 120_000, 600_000];

const limiter = new OrgConcurrencyLimiter({
  perOrg: config.WEBHOOK_PER_ORG_CONCURRENCY,
  global: config.WEBHOOK_GLOBAL_CONCURRENCY,
});

const queue = createQueue<WebhookDeliveryJobData>(WEBHOOK_DELIVERY_QUEUE);
const renderedQueue = createQueue<WebhookDeliveryJobData>(WEBHOOK_RENDERED_QUEUE);

export async function processWebhookDelivery(job: IJob<WebhookDeliveryJobData>): Promise<void> {
  const delivery = await webhookDeliveryService.getDelivery(job.data.deliveryId);
  if (!delivery) {
    console.warn(`[WebhookDelivery] delivery ${job.data.deliveryId} not found, skipping`);
    return;
  }
  if (delivery.status === 'delivered' || delivery.status === 'dead') {
    return; // idempotent: already terminal
  }

  const meta = (delivery.metadata ?? {}) as Record<string, unknown>;
  const attemptNumber = delivery.attempt_count + 1;

  // The TLP label as it is now, for a first try, a retry and a replay alike.
  const stored = {
    url: delivery.url,
    payload: meta.payload,
    render: meta.render as { kind: MessagingKind; message: ChannelMessage } | undefined,
  };
  const about = deliveryRefs(meta.incidentRefs as IncidentRefs | undefined, meta.payload);
  let outgoing = await restrictDelivery(delivery.organization_id, stored, about);
  if (outgoing.restricted || meta.restricted) {
    outgoing = await restrictDedupKey(delivery.organization_id, outgoing);
  }
  if (outgoing.restricted && !meta.restricted) {
    await webhookDeliveryService.replaceContent(delivery.id, {
      ...meta,
      ...(outgoing.render ? { render: outgoing.render } : { payload: outgoing.payload }),
      restricted: true,
    });
  }
  const { render, payload } = outgoing;

  const result: DeliverOnceResult & { notSent?: boolean } = await limiter.run(delivery.organization_id, () =>
    render
      ? sendStoredMessage(render, {
          organizationId: delivery.organization_id,
          eventType: delivery.event_type,
          channelId: (meta.channelId as string) ?? undefined,
          ruleId: (meta.ruleId as string) ?? undefined,
        })
      : deliverOnce({
          url: delivery.url,
          body: payload,
          organizationId: delivery.organization_id,
          eventType: delivery.event_type,
          signingSecret: (meta.signingSecret as string) ?? undefined,
          headers: (meta.headers as Record<string, string>) ?? undefined,
          method: (meta.method as string) ?? undefined,
          channelId: (meta.channelId as string) ?? undefined,
          ruleId: (meta.ruleId as string) ?? undefined,
        })
  );

  // Nothing was attempted and no retry can help: close it.
  if (result.notSent) {
    await webhookDeliveryService.markDead(delivery.id, delivery.attempt_count, result.error ?? 'not sent');
    return;
  }

  await webhookDeliveryService.recordAttempt(
    delivery.id,
    {
      attemptNumber,
      statusCode: result.statusCode ?? null,
      durationMs: result.durationMs,
      responseExcerpt: result.responseExcerpt ?? null,
      error: result.error ?? null,
    },
    config.WEBHOOK_DELIVERY_LOG_LIMIT
  );

  if (result.success) {
    await webhookDeliveryService.markDelivered(delivery.id);
    return;
  }

  const canRetry = result.retryable && attemptNumber < delivery.max_attempts;
  if (!canRetry) {
    await webhookDeliveryService.markDead(delivery.id, attemptNumber, result.error ?? 'delivery failed');
    return;
  }

  const delay = Math.max(
    BACKOFF_SCHEDULE_MS[Math.min(attemptNumber - 1, BACKOFF_SCHEDULE_MS.length - 1)],
    result.retryDelayMs ?? 0
  );
  const nextAttemptAt = new Date(Date.now() + delay);
  await webhookDeliveryService.markRetrying(delivery.id, attemptNumber, nextAttemptAt, result.error ?? 'delivery failed');
  // Per-attempt jobKey dedupes a retry if two workers race the same job.
  await (render ? renderedQueue : queue).add('deliver', { deliveryId: delivery.id }, {
    delay,
    maxAttempts: 1,
    jobKey: `webhook-retry-${delivery.id}-${attemptNumber}`,
    removeOnComplete: true,
    removeOnFail: true,
  });
}
