import type { Severity } from '@logtide/shared';
import type { IncidentRefs } from '../incidents/outgoing.js';
export interface DeliverOnceParams {
  url: string;
  body: unknown;
  organizationId: string | null;
  eventType: string;
  signingSecret?: string;
  headers?: Record<string, string>;
  /** HTTP method, defaults to POST. */
  method?: string;
  /** Extra context forwarded to the beforeWebhookDispatch hook. */
  channelId?: string;
  ruleId?: string;
  /**
   * For a request that carries secrets. `url`, `headers` and `body` above are
   * then only what the hooks see: the request is built afterwards from the body
   * as they left it. Headers a hook adds are kept, the wire ones win. The
   * response body is never stored and redirects are not followed.
   */
  wire?: {
    build: (body: unknown) => { url: string; method: string; headers: Record<string, string>; body: unknown };
    secrets: string[];
    explainError: (status: number, body: string) => string;
    retryDelayMs?: (status: number, body: string) => number | undefined;
    retryable?: (status: number) => boolean;
  };
}

export interface DeliverOnceResult {
  success: boolean;
  statusCode?: number;
  durationMs: number;
  responseExcerpt?: string;
  error?: string;
  /** Whether a failure is worth retrying (network/timeout/5xx/429). */
  retryable: boolean;
  /** Shortest wait before the retry, when the service asked for one. */
  retryDelayMs?: number;
}

export type MessagingKind = 'telegram' | 'pushover' | 'ntfy' | 'jsm';

/** What a rendered channel says, stored with the delivery. It holds no destination secret. */
export interface ChannelMessage {
  title: string;
  body: string;
  severity?: Severity;
  link?: string;
  action: 'trigger' | 'resolve';
  dedupKey: string;
  /** ISO time of the event, shown in the text: a retried message can arrive late. */
  occurredAt?: string;
}

interface EnqueueCommon {
  organizationId: string;
  eventType: string;
  /** Stable id for idempotency. Defaults to a hash of the content if omitted. */
  eventId?: string;
  metadata?: Record<string, unknown>;
  maxAttempts?: number;
  channelId?: string;
  ruleId?: string;
  /**
   * The incident the message is about, for the TLP label. Required whenever
   * there is one: see `modules/incidents/outgoing.ts`.
   */
  about?: IncidentRefs;
}

/** A finished request: URL, headers and payload are stored with the delivery. */
type EnqueueRequest = EnqueueCommon & {
  url: string;
  payload: unknown;
  signingSecret?: string;
  headers?: Record<string, string>;
  /** HTTP method for the queued request, defaults to POST. */
  method?: string;
  render?: never;
};

/** A message for a channel: the request is built from the channel when it is sent. */
type EnqueueRendered = EnqueueCommon & {
  channelId: string;
  render: {
    kind: MessagingKind;
    message: ChannelMessage;
    /** Public address shown in the delivery log (a server origin, never a path). */
    destination?: string;
  };
  url?: never;
  payload?: never;
  signingSecret?: never;
  headers?: never;
  method?: never;
};

export type EnqueueParams = EnqueueRequest | EnqueueRendered;

export interface WebhookDeliveryJobData {
  deliveryId: string;
}
