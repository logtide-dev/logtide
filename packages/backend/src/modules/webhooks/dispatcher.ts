/**
 * Webhook dispatcher (#218).
 *
 * `deliverOnce` is the single-attempt primitive shared by the synchronous
 * notification-channel provider and the queued retry layer: it runs the
 * beforeWebhookDispatch hook, signs the body, and sends via the SSRF guard.
 * `enqueue` layers persistence + retry + DLQ on top.
 */
import { createHash } from 'crypto';
import { config } from '../../config/index.js';
import { safeFetch, SsrfBlockedError, RequestRefusedError, TooManyRedirectsError } from '../../utils/ssrf-guard.js';
import { hooks, HookRejectionError } from '../../hooks/index.js';
import { buildSignatureHeaders } from './signing.js';
import { formatOutbound } from './formatters/index.js';
import { deliverySecrets, redactText, scrub, dropCutTail } from './redact.js';
import { readCapped, discardBody } from '../../utils/read-capped.js';
import { createQueue } from '../../queue/connection.js';
import { webhookDeliveryService } from './service.js';
import { deliveryRefs, restrictDelivery } from '../incidents/outgoing.js';
import { WEBHOOK_DELIVERY_QUEUE, WEBHOOK_RENDERED_QUEUE } from './queues.js';
import type {
  DeliverOnceParams,
  DeliverOnceResult,
  EnqueueParams,
  MessagingKind,
  WebhookDeliveryJobData,
} from './types.js';

const RESPONSE_EXCERPT_MAX = 500;
/** How much of a webhook's answer is read at most. */
const RESPONSE_READ_MAX = 64 * 1024;

async function readAnswer(response: Response): Promise<{ text: string; truncated: boolean }> {
  try {
    const { data, truncated } = await readCapped(response, RESPONSE_READ_MAX);
    return { text: data.toString('utf8'), truncated };
  } catch {
    return { text: '', truncated: false };
  }
}

export async function deliverOnce(params: DeliverOnceParams): Promise<DeliverOnceResult> {
  const started = Date.now();

  /** Fire afterWebhookDispatch fire-and-forget. Covers 5 of the 6 return paths (the
   *  invalid-URL early return intentionally skips it: no delivery attempt was made). */
  function fireAfterDispatch(result: DeliverOnceResult): void {
    if (!hooks.hasHandlers('afterWebhookDispatch')) return;
    void hooks.runAfter('afterWebhookDispatch', {
      organizationId: params.organizationId ?? null,
      channelId: params.channelId,
      ruleId: params.ruleId,
      eventType: params.eventType,
      url: params.url,
      success: result.success,
      statusCode: result.statusCode ?? null,
      durationMs: result.durationMs,
      error: result.error ?? null,
      retryable: result.retryable,
    });
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'LogTide/1.0',
    ...(params.headers ?? {}),
  };

  // Lifecycle hook (#216): last interception point before the outbound call.
  // Runs BEFORE the body is serialized and signed so that header/body mutations
  // made by the hook reach the actual request (and are covered by the signature).
  if (hooks.hasHandlers('beforeWebhookDispatch')) {
    let targetHost: string;
    try {
      targetHost = new URL(params.url).hostname;
    } catch {
      return { success: false, durationMs: Date.now() - started, error: 'Invalid webhook URL', retryable: false };
    }
    try {
      await hooks.run('beforeWebhookDispatch', {
        organizationId: params.organizationId,
        channelId: params.channelId,
        ruleId: params.ruleId,
        url: params.url,
        targetHost,
        headers,
        body: params.body as Record<string, unknown>,
      });
    } catch (e) {
      const msg = e instanceof HookRejectionError ? `rejected: ${e.message}` : 'blocked: hook failed';
      const result: DeliverOnceResult = { success: false, durationMs: Date.now() - started, error: `Webhook dispatch ${msg}`, retryable: false };
      fireAfterDispatch(result);
      return result;
    }
  }

  if (params.wire) {
    const result = await sendWire(params.wire, headers, params.body, started);
    fireAfterDispatch(result);
    return result;
  }

  // Serialize and sign AFTER the hook so mutations are included.
  // Destination-specific body shape runs here too: after the hook, so handlers
  // keep seeing the canonical envelope whatever the destination, and before
  // signing, so the signature covers the bytes actually sent.
  const bodyString = JSON.stringify(formatOutbound(params.url, params.body ?? {}));
  if (params.signingSecret) {
    const unix = Math.floor(Date.now() / 1000);
    Object.assign(headers, buildSignatureHeaders(params.signingSecret, bodyString, unix));
  }
  // Always advertise the envelope version so receivers can version-check without
  // parsing the body. Placed after hook mutation so it cannot be silently overwritten.
  headers['X-Logtide-Event-Version'] = '1';

  try {
    const response = await safeFetch(
      params.url,
      {
        method: params.method ?? 'POST',
        headers,
        body: bodyString,
        signal: AbortSignal.timeout(config.WEBHOOK_REQUEST_TIMEOUT_MS),
      },
      { allowPrivate: config.MONITOR_ALLOW_PRIVATE_TARGETS, keepPost: true }
    );

    const durationMs = Date.now() - started;
    if (response.ok) {
      discardBody(response);
      const result: DeliverOnceResult = { success: true, statusCode: response.status, durationMs, retryable: false };
      fireAfterDispatch(result);
      return result;
    }
    // Redacted first and cut after: a cut through a secret would hide it from the redaction.
    const secrets = deliverySecrets({
      url: params.url,
      metadata: { headers, signingSecret: params.signingSecret, payload: params.body },
    });
    const answer = await readAnswer(response);
    const redacted = redactText(answer.text, secrets);
    const excerpt = (answer.truncated ? dropCutTail(redacted, secrets) : redacted).slice(0, RESPONSE_EXCERPT_MAX);
    const result: DeliverOnceResult = {
      success: false,
      statusCode: response.status,
      durationMs,
      responseExcerpt: excerpt,
      error: `HTTP ${response.status} ${response.statusText}`,
      retryable: response.status >= 500 || response.status === 429,
    };
    fireAfterDispatch(result);
    return result;
  } catch (e) {
    const durationMs = Date.now() - started;
    if (e instanceof RequestRefusedError) {
      const result: DeliverOnceResult = {
        success: false,
        statusCode: e.status,
        durationMs,
        error: e.message,
        retryable: false,
      };
      fireAfterDispatch(result);
      return result;
    }
    if (e instanceof SsrfBlockedError) {
      const result: DeliverOnceResult = {
        success: false,
        durationMs,
        error:
          e instanceof TooManyRedirectsError
            ? 'The address keeps redirecting and was given up on. Check the webhook address for a redirect loop'
            : 'Webhook URLs pointing to private/internal addresses are not allowed',
        retryable: false,
      };
      fireAfterDispatch(result);
      return result;
    }
    // Network errors and timeouts (AbortError) are transient.
    const result: DeliverOnceResult = {
      success: false,
      durationMs,
      error: e instanceof Error ? e.message : 'Unknown error',
      retryable: true,
    };
    fireAfterDispatch(result);
    return result;
  }
}

/**
 * The attempt of a request that carries secrets. Nothing of it is kept except
 * the status and the explanation, scrubbed: no response body, no raw network
 * error (it can quote the URL), and no redirect that would hand the secret on.
 */
async function sendWire(
  wire: NonNullable<DeliverOnceParams['wire']>,
  hookHeaders: Record<string, string>,
  hookBody: unknown,
  started: number
): Promise<DeliverOnceResult> {
  const elapsed = () => Date.now() - started;
  const fail = (error: string, retryable: boolean): DeliverOnceResult => ({
    success: false,
    durationMs: elapsed(),
    error,
    retryable,
  });

  let request;
  try {
    request = wire.build(hookBody);
  } catch {
    // The error could quote the config, so it is not passed on.
    return fail('Invalid destination configuration', false);
  }

  try {
    const response = await safeFetch(
      request.url,
      {
        method: request.method,
        headers: { ...hookHeaders, ...request.headers },
        body: JSON.stringify(request.body),
        signal: AbortSignal.timeout(config.WEBHOOK_REQUEST_TIMEOUT_MS),
      },
      { allowPrivate: config.MONITOR_ALLOW_PRIVATE_TARGETS, maxRedirects: 0 }
    );
    if (response.ok) {
      discardBody(response);
      return { success: true, statusCode: response.status, durationMs: elapsed(), retryable: false };
    }
    const { text: body, truncated } = await readAnswer(response);
    const shown = scrub(body, wire.secrets);
    const explained = scrub(
      wire.explainError(response.status, truncated ? dropCutTail(shown, wire.secrets) : shown),
      wire.secrets
    );
    return {
      ...fail(
        `HTTP ${response.status}: ${explained}`.slice(0, RESPONSE_EXCERPT_MAX),
        wire.retryable?.(response.status) ?? (response.status >= 500 || response.status === 429)
      ),
      statusCode: response.status,
      retryDelayMs: wire.retryDelayMs?.(response.status, body),
    };
  } catch (e) {
    const host = new URL(request.url).host;
    if (e instanceof SsrfBlockedError) {
      if (e instanceof TooManyRedirectsError) {
        return fail(`${host} answered with a redirect; check the server address`, false);
      }
      if (e.message.startsWith('Could not resolve')) return fail(`Could not resolve ${host}`, true);
      return fail(`${host} is a private or internal address, which is not allowed`, false);
    }
    if (e instanceof RequestRefusedError) return fail(e.message, false);
    const timedOut = e instanceof Error && e.name === 'TimeoutError';
    return fail(timedOut ? `${host} did not answer in time` : `Could not reach ${host}`, true);
  }
}

export { WEBHOOK_DELIVERY_QUEUE };
const webhookQueue = createQueue<WebhookDeliveryJobData>(WEBHOOK_DELIVERY_QUEUE);
const renderedQueue = createQueue<WebhookDeliveryJobData>(WEBHOOK_RENDERED_QUEUE);

/** Delivery log address of a rendered message when the caller gives none. */
const RENDERED_DESTINATIONS: Record<MessagingKind, string> = {
  telegram: 'https://api.telegram.org',
  pushover: 'https://api.pushover.net',
  ntfy: 'https://ntfy.invalid',
  jsm: 'https://api.atlassian.com',
};

function deriveEventId(params: EnqueueParams): string {
  if (params.eventId) return params.eventId;
  if (params.render) {
    return createHash('sha256')
      .update(`${params.channelId}\n${JSON.stringify(params.render.message)}`)
      .digest('hex')
      .slice(0, 32);
  }
  // When the payload is a webhook envelope its id is already globally unique
  // and stable; use it directly so the jobKey deduplicates on the envelope id.
  // Fall back to a content hash for non-envelope payloads.
  if (
    params.payload !== null &&
    typeof params.payload === 'object' &&
    'id' in params.payload &&
    typeof (params.payload as Record<string, unknown>).id === 'string' &&
    ((params.payload as Record<string, unknown>).id as string).startsWith('evt_')
  ) {
    return (params.payload as Record<string, unknown>).id as string;
  }
  return createHash('sha256')
    .update(`${params.url}\n${JSON.stringify(params.payload ?? {})}`)
    .digest('hex')
    .slice(0, 32);
}

export const webhookDispatcher = {
  deliverOnce,

  /**
   * Persist a delivery row and enqueue it.
   *
   * Deduplication of upstream double-enqueues is done here, explicitly and
   * bounded: an identical event already in flight and created within
   * WEBHOOK_DEDUP_WINDOW_MS returns that delivery instead of creating a second
   * one. It deliberately does NOT ride on the queue's job key, because key
   * retention differs per backend: BullMQ keeps a completed job's id forever
   * unless removeOnComplete is set, which turned dedup into permanent
   * suppression and left every later occurrence stranded at status='pending'.
   * The job key is per delivery row (unique by construction) so the queue can
   * only ever collapse two workers racing the same row.
   *
   * Retries are driven manually by the job re-enqueueing itself, so the queue's
   * own retry is disabled (maxAttempts: 1).
   */
  async enqueue(params: EnqueueParams): Promise<{ deliveryId: string }> {
    const eventId = deriveEventId(params);

    const inFlight = await webhookDeliveryService.findInFlightDelivery({
      organizationId: params.organizationId,
      eventType: params.eventType,
      eventId,
      since: new Date(Date.now() - config.WEBHOOK_DEDUP_WINDOW_MS),
    });
    if (inFlight) return { deliveryId: inFlight.id };

    // With a RED incident nothing more than the label and the link is even stored.
    const about = deliveryRefs(params.about, params.payload);
    const out = await restrictDelivery(
      params.organizationId,
      { url: params.url, payload: params.payload, render: params.render },
      about
    );

    const delivery = await webhookDeliveryService.createDelivery({
      organizationId: params.organizationId,
      eventType: params.eventType,
      eventId,
      url: params.render
        ? (params.render.destination ?? RENDERED_DESTINATIONS[params.render.kind])
        : params.url,
      maxAttempts: params.maxAttempts ?? config.WEBHOOK_MAX_ATTEMPTS,
      metadata: {
        ...(params.render
          ? { render: { kind: out.render!.kind, message: out.render!.message } }
          : {
              payload: out.payload as Record<string, unknown>,
              signingSecret: params.signingSecret ?? null,
              headers: params.headers ?? null,
              method: params.method ?? null,
            }),
        channelId: params.channelId ?? null,
        ruleId: params.ruleId ?? null,
        ...(params.metadata ?? {}),
        // Looked at again when it is sent: the label can be raised meanwhile.
        // Always written: a row without it is older than the TLP label.
        incidentRefs: about ?? {},
        ...(out.restricted ? { restricted: true } : {}),
      },
    });
    try {
      await (params.render ? renderedQueue : webhookQueue).add('deliver', { deliveryId: delivery.id }, {
        jobKey: `webhook-${delivery.id}`,
        maxAttempts: 1,
        removeOnComplete: true,
        removeOnFail: true,
      });
    } catch (error) {
      // Nobody will deliver it: left as pending it would make a second try look already on its way.
      await webhookDeliveryService.deleteDelivery(delivery.id);
      throw error;
    }
    return { deliveryId: delivery.id };
  },

  /**
   * Re-enqueue an already-persisted delivery (used by manual replay). The
   * jobKey dedupes rapid double-replays of the same delivery; removeOnComplete
   * keeps that dedup window to the job's lifetime instead of forever, so a
   * delivery can be replayed again later.
   */
  async enqueueExisting(deliveryId: string): Promise<void> {
    const delivery = await webhookDeliveryService.getDelivery(deliveryId);
    const rendered = !!(delivery?.metadata as { render?: unknown } | null | undefined)?.render;
    await (rendered ? renderedQueue : webhookQueue).add('deliver', { deliveryId }, {
      jobKey: `webhook-replay-${deliveryId}`,
      maxAttempts: 1,
      removeOnComplete: true,
      removeOnFail: true,
    });
  },
};
