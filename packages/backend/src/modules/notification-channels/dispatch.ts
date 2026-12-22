/**
 * Dispatch helpers for the notification jobs: on-call services (PagerDuty, Jira
 * Service Management) and messaging channels (Telegram, Pushover, ntfy).
 *
 * Jobs resolve their channels, then hand the targets here. Deliveries go
 * through the webhook dispatcher (persisted, retried with backoff, DLQ), so a
 * 429 or 5xx is retried and a 400 is not. PagerDuty gets its event body built
 * here; Jira Service Management is rendered when it is sent, so its API key is
 * not stored with the delivery.
 */

import type { WebhookEventType } from '@logtide/shared';
import { webhookDispatcher } from '../webhooks/index.js';
import { webhookDeliveryService } from '../webhooks/service.js';
import type { IncidentRefs } from '../incidents/outgoing.js';
import type { ChannelMessage, MessagingKind } from '../webhooks/types.js';
import {
  PAGERDUTY_EVENTS_URL,
  buildPagerDutyEvent,
  type PagerDutyAction,
  type PagerDutyInputSeverity,
} from './providers/pagerduty-event.js';

export interface OnCallNotify {
  organizationId: string;
  action: PagerDutyAction;
  dedupKey: string;
  eventType: WebhookEventType;
  summary?: string;
  severity?: PagerDutyInputSeverity;
  link?: string;
  details?: Record<string, unknown>;
  ruleId?: string;
  /** The incident the page is about, see `modules/incidents/outgoing.ts`. */
  about?: IncidentRefs;
}

export interface OnCallTarget {
  channelId: string;
  service: 'pagerduty' | 'jsm';
  /** PagerDuty only. */
  routingKey?: string;
}

/** The short text of an event, from the details PagerDuty gets as custom_details. */
function shortText(details: Record<string, unknown> | undefined): string {
  const text = details?.message ?? details?.description;
  return typeof text === 'string' ? text : '';
}

export async function notifyOnCall(target: OnCallTarget, event: OnCallNotify): Promise<void> {
  // Trigger and resolve are independent deliveries with their own retries, so
  // a retrying trigger could open an incident after its resolve was sent (or
  // the reverse). The newer action retires the still-retrying opposite one,
  // and its dead row also stops the in-flight dedup from folding a new
  // trigger into an old one across a resolve. Best effort: never blocks.
  const opposite: PagerDutyAction = event.action === 'resolve' ? 'trigger' : 'resolve';
  try {
    await webhookDeliveryService.supersedeInFlight(
      event.organizationId,
      `${event.dedupKey}:${opposite}:${target.channelId}`,
      `superseded by ${event.action}`
    );
  } catch (error) {
    console.error(
      '[OnCall] could not supersede in-flight deliveries:',
      error instanceof Error ? error.message : error
    );
  }

  const common = {
    organizationId: event.organizationId,
    eventType: event.eventType,
    eventId: `${event.dedupKey}:${event.action}:${target.channelId}`,
    channelId: target.channelId,
    ruleId: event.ruleId,
    about: event.about,
  };

  if (target.service === 'jsm') {
    await webhookDispatcher.enqueue({
      ...common,
      render: {
        kind: 'jsm',
        message: {
          title: event.summary || 'LogTide notification',
          body: shortText(event.details),
          severity: event.severity,
          link: event.link,
          action: event.action,
          dedupKey: event.dedupKey,
        },
      },
    });
    return;
  }

  await webhookDispatcher.enqueue({
    ...common,
    url: PAGERDUTY_EVENTS_URL,
    payload: buildPagerDutyEvent({
      routingKey: target.routingKey!,
      action: event.action,
      dedupKey: event.dedupKey,
      summary: event.summary,
      severity: event.severity,
      link: event.link,
      details: event.details,
    }),
  });
}

/** Fan out to every target; one failing one never blocks the others and nothing throws. */
export async function notifyOnCallTargets(targets: OnCallTarget[], event: OnCallNotify): Promise<void> {
  const results = await Promise.allSettled(targets.map((t) => notifyOnCall(t, event)));
  results.forEach((result, i) => {
    if (result.status === 'rejected') {
      console.error(
        `[OnCall] enqueue failed for channel ${targets[i].channelId}:`,
        result.reason instanceof Error ? result.reason.message : result.reason
      );
    }
  });
}

export interface MessagingTarget {
  channelId: string;
  name: string;
  kind: MessagingKind;
  /** ntfy server origin, for the delivery log. */
  destination?: string;
}

export interface ChannelNotify {
  organizationId: string;
  eventType: WebhookEventType;
  /** Identifies the event; the channel id is added to it for deduplication. */
  eventKey: string;
  ruleId?: string;
  metadata?: Record<string, unknown>;
  message: ChannelMessage;
  about?: IncidentRefs;
}

export async function notifyMessaging(target: MessagingTarget, event: ChannelNotify): Promise<void> {
  // As for on-call above: a message still being retried must not arrive after
  // the one that reverses it ("down" after "recovered"). Best effort.
  const opposite = event.message.action === 'resolve' ? 'trigger' : 'resolve';
  try {
    await webhookDeliveryService.supersedeRendered(
      event.organizationId,
      target.channelId,
      event.message.dedupKey,
      opposite,
      `superseded by ${event.message.action}`
    );
  } catch (error) {
    console.error(
      '[Channels] could not supersede in-flight deliveries:',
      error instanceof Error ? error.message : error
    );
  }

  await webhookDispatcher.enqueue({
    organizationId: event.organizationId,
    eventType: event.eventType,
    eventId: `${event.eventKey}:${target.channelId}`,
    channelId: target.channelId,
    ruleId: event.ruleId,
    metadata: event.metadata,
    about: event.about,
    render: {
      kind: target.kind,
      message: { ...event.message, occurredAt: event.message.occurredAt ?? new Date().toISOString() },
      destination: target.destination,
    },
  });
}

/** Queue one message per channel; a failing one never blocks the others and nothing throws. */
export async function notifyMessagingTargets(targets: MessagingTarget[], event: ChannelNotify): Promise<void> {
  const results = await Promise.allSettled(targets.map((target) => notifyMessaging(target, event)));
  results.forEach((result, i) => {
    if (result.status === 'rejected') {
      console.error(
        `[Channels] enqueue failed for channel ${targets[i].channelId}:`,
        result.reason instanceof Error ? result.reason.message : result.reason
      );
    }
  });
}

/** Host of a webhook URL for logs and stored errors; the path often carries the secret. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'webhook';
  }
}
