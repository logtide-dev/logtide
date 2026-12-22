/**
 * Persistence for webhook deliveries (#218). One logical delivery row plus a
 * bounded per-delivery attempt log. The DLQ is simply status='dead'.
 */
import { db } from '../../database/connection.js';
import { sql, type Selectable } from 'kysely';
import type { WebhookDeliveriesTable, WebhookDeliveryAttemptsTable } from '../../database/types.js';
import { reduceUrlToHost } from '../notification-channels/serialize.js';
import { deliverySecrets, redactText } from './redact.js';

/** Headers up to this size are read with a page of deliveries. */
const LIST_HEADER_BYTES = 32 * 1024;

export type DeliveryRow = Selectable<WebhookDeliveriesTable>;
export type DeliveryAttemptRow = Selectable<WebhookDeliveryAttemptsTable>;

interface CreateDeliveryInput {
  organizationId: string;
  eventType: string;
  eventId: string;
  url: string;
  maxAttempts: number;
  metadata?: Record<string, unknown>;
}

interface RecordAttemptInput {
  attemptNumber: number;
  statusCode?: number | null;
  durationMs?: number | null;
  responseExcerpt?: string | null;
  error?: string | null;
}

interface ListOptions {
  status?: string;
  channelId?: string;
  limit: number;
  offset: number;
}

export const webhookDeliveryService = {
  async createDelivery(input: CreateDeliveryInput): Promise<DeliveryRow> {
    return db
      .insertInto('webhook_deliveries')
      .values({
        organization_id: input.organizationId,
        event_type: input.eventType,
        event_id: input.eventId,
        url: input.url,
        status: 'pending',
        attempt_count: 0,
        max_attempts: input.maxAttempts,
        metadata: input.metadata ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  },

  /**
   * Find a delivery for the same logical event that is still in flight and was
   * created after `since`. Used to suppress double-enqueues without letting the
   * suppression outlive the event: terminal rows (delivered, dead) and rows
   * older than the window never match.
   */
  async findInFlightDelivery(input: {
    organizationId: string;
    eventType: string;
    eventId: string;
    since: Date;
  }): Promise<DeliveryRow | undefined> {
    return db
      .selectFrom('webhook_deliveries')
      .selectAll()
      .where('organization_id', '=', input.organizationId)
      .where('event_type', '=', input.eventType)
      .where('event_id', '=', input.eventId)
      .where('status', 'in', ['pending', 'failed'])
      // A resend of an old message must not swallow the same event happening again.
      .where(sql<boolean>`metadata->>'resentFrom' IS NULL`)
      .where('created_at', '>=', input.since)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
  },

  /** Cuts the stored content down once its incident became TLP:RED. */
  async replaceContent(id: string, metadata: Record<string, unknown>): Promise<void> {
    await db.updateTable('webhook_deliveries').set({ metadata }).where('id', '=', id).execute();
  },

  /** A delivery the queue did not accept. */
  async deleteDelivery(id: string): Promise<void> {
    // tenant-scope-ok: the row the caller has just created, by its id
    await db.deleteFrom('webhook_deliveries').where('id', '=', id).execute();
  },

  async getDelivery(id: string): Promise<DeliveryRow | undefined> {
    return db.selectFrom('webhook_deliveries').selectAll().where('id', '=', id).executeTakeFirst();
  },

  async recordAttempt(deliveryId: string, input: RecordAttemptInput, logLimit: number): Promise<void> {
    await db
      .insertInto('webhook_delivery_attempts')
      .values({
        delivery_id: deliveryId,
        attempt_number: input.attemptNumber,
        status_code: input.statusCode ?? null,
        duration_ms: input.durationMs ?? null,
        response_excerpt: input.responseExcerpt ?? null,
        error: input.error ?? null,
      })
      .execute();

    // Prune to the last `logLimit` attempts for this delivery.
    // Order by created_at desc, attempt_number desc for determinism when timestamps collide.
    const keep = await db
      .selectFrom('webhook_delivery_attempts')
      .select('id')
      .where('delivery_id', '=', deliveryId)
      .orderBy('created_at', 'desc')
      .orderBy('attempt_number', 'desc')
      .limit(logLimit)
      .execute();
    const keepIds = keep.map((r) => r.id);
    if (keepIds.length > 0) {
      await db
        .deleteFrom('webhook_delivery_attempts')
        .where('delivery_id', '=', deliveryId)
        .where('id', 'not in', keepIds)
        .execute();
    }
  },

  async markDelivered(id: string, attemptCount?: number): Promise<void> {
    await db
      .updateTable('webhook_deliveries')
      .set({ status: 'delivered', attempt_count: attemptCount, updated_at: new Date(), next_attempt_at: null })
      .where('id', '=', id)
      .execute();
  },

  async markRetrying(id: string, attemptCount: number, nextAttemptAt: Date, lastError: string): Promise<void> {
    await db
      .updateTable('webhook_deliveries')
      .set({ status: 'failed', attempt_count: attemptCount, next_attempt_at: nextAttemptAt, last_error: lastError, updated_at: new Date() })
      .where('id', '=', id)
      // A row already moved to dead (superseded by a later event) stays dead.
      .where('status', 'in', ['pending', 'failed'])
      .execute();
  },

  async markDead(id: string, attemptCount: number, lastError: string): Promise<void> {
    await db
      .updateTable('webhook_deliveries')
      .set({ status: 'dead', attempt_count: attemptCount, next_attempt_at: null, last_error: lastError, updated_at: new Date() })
      .where('id', '=', id)
      .execute();
  },

  /**
   * Retire in-flight deliveries (pending or failed, i.e. still retrying) of
   * one logical event so a later, opposite event wins. Terminal rows are never
   * touched. Returns how many rows were retired.
   */
  async supersedeInFlight(organizationId: string, eventId: string, reason: string): Promise<number> {
    const rows = await db
      .updateTable('webhook_deliveries')
      .set({ status: 'dead', next_attempt_at: null, last_error: reason, updated_at: new Date() })
      .where('organization_id', '=', organizationId)
      .where('event_id', '=', eventId)
      .where('status', 'in', ['pending', 'failed'])
      .returning('id')
      .execute();
    return rows.length;
  },

  /**
   * The same for rendered messages of one channel, found by what they say: the
   * pending `action` of one dedup key. Returns how many rows were retired.
   */
  async supersedeRendered(
    organizationId: string,
    channelId: string,
    dedupKey: string,
    action: 'trigger' | 'resolve',
    reason: string
  ): Promise<number> {
    const rows = await db
      .updateTable('webhook_deliveries')
      .set({ status: 'dead', next_attempt_at: null, last_error: reason, updated_at: new Date() })
      .where('organization_id', '=', organizationId)
      .where('status', 'in', ['pending', 'failed'])
      .where(sql<boolean>`metadata->>'channelId' = ${channelId}`)
      .where(sql<boolean>`metadata->'render'->'message'->>'dedupKey' = ${dedupKey}`)
      .where(sql<boolean>`metadata->'render'->'message'->>'action' = ${action}`)
      .returning('id')
      .execute();
    return rows.length;
  },

  /**
   * Whether this destination was since told something else about the same
   * on-call alert. Resends do not count: only the latest message is ever copied.
   */
  async hasNewerForAlert(source: DeliveryRow, dedupKey: string): Promise<boolean> {
    const meta = source.metadata as { channelId: string };
    const newer = await db
      .selectFrom('webhook_deliveries')
      .select('id')
      .where('organization_id', '=', source.organization_id)
      .where(sql<boolean>`metadata->>'channelId' = ${meta.channelId}`)
      // Compared in the database: a Date would lose the microseconds.
      .where('created_at', '>', (eb) =>
        eb.selectFrom('webhook_deliveries').select('created_at').where('id', '=', source.id)
      )
      .where(sql<boolean>`metadata->>'resentFrom' IS NULL`)
      .where(
        sql<boolean>`coalesce(metadata->'payload'->>'dedup_key', metadata->'render'->'message'->>'dedupKey') = ${dedupKey}`
      )
      .limit(1)
      .executeTakeFirst();
    return !!newer;
  },

  /** Scrub what the earlier attempts kept, while the secrets they may quote are still known. */
  async scrubAttempts(delivery: DeliveryRow): Promise<void> {
    for (const attempt of redactAttemptsForApi(delivery, await this.listAttempts(delivery.id))) {
      await db
        .updateTable('webhook_delivery_attempts')
        .set({ error: attempt.error, response_excerpt: attempt.response_excerpt })
        .where('id', '=', attempt.id)
        .execute();
    }
  },

  /** Put a dead letter back in line. Undefined when it is not dead (any more). */
  async resetForReplay(id: string, metadata?: Record<string, unknown>): Promise<DeliveryRow | undefined> {
    return db
      .updateTable('webhook_deliveries')
      .set({
        status: 'pending',
        attempt_count: 0,
        next_attempt_at: null,
        last_error: null,
        updated_at: new Date(),
        ...(metadata ? { metadata } : {}),
      })
      .where('id', '=', id)
      .where('status', '=', 'dead')
      .returningAll()
      .executeTakeFirst();
  },

  /**
   * A new delivery with the content of a delivered one, which stays as it is.
   * Undefined while an earlier resend of it is still on its way.
   */
  async createResend(id: string, fresh?: Record<string, unknown>): Promise<DeliveryRow | undefined> {
    return db.transaction().execute(async (trx) => {
      // The lock makes two requests for the same delivery take turns.
      const source = await trx
        .selectFrom('webhook_deliveries')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const inFlight = await trx
        .selectFrom('webhook_deliveries')
        .select('id')
        .where('organization_id', '=', source.organization_id)
        .where('event_type', '=', source.event_type)
        .where('event_id', '=', source.event_id)
        .where('status', 'in', ['pending', 'failed'])
        .where(sql<boolean>`metadata->>'resentFrom' = ${id}`)
        .executeTakeFirst();
      if (inFlight) return undefined;

      return trx
        .insertInto('webhook_deliveries')
        .values({
          organization_id: source.organization_id,
          event_type: source.event_type,
          event_id: source.event_id,
          url: source.url,
          status: 'pending',
          attempt_count: 0,
          max_attempts: source.max_attempts,
          metadata: { ...(source.metadata as Record<string, unknown> | null), ...fresh, resentFrom: id },
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  },

  async listDeliveries(organizationId: string, opts: ListOptions): Promise<DeliveryRow[]> {
    // A page is many rows, so it leaves headers and payloads in the database:
    // a single delivery is read whole by getDelivery. What scrubbing the stored
    // error needs comes along, only for the rows that have one; with headers too
    // large for that, the error is left to the single delivery too.
    const scrubbable = sql<boolean>`octet_length(coalesce(metadata->>'headers', '')) <= ${LIST_HEADER_BYTES}`;
    let q = db
      .selectFrom('webhook_deliveries')
      .select([
        'id',
        'organization_id',
        'event_type',
        'event_id',
        'url',
        'status',
        'attempt_count',
        'max_attempts',
        'next_attempt_at',
        'created_at',
        'updated_at',
        sql<string | null>`CASE WHEN ${scrubbable} THEN last_error END`.as('last_error'),
        sql<Record<string, unknown> | null>`(metadata - 'headers' - 'payload') || jsonb_strip_nulls(jsonb_build_object(
          'headers', CASE WHEN last_error IS NOT NULL AND ${scrubbable} THEN metadata->'headers' END,
          'payload', CASE WHEN last_error IS NOT NULL AND metadata->'payload'->'routing_key' IS NOT NULL
            THEN jsonb_build_object('routing_key', metadata->'payload'->'routing_key') END
        ))`.as('metadata'),
      ])
      .where('organization_id', '=', organizationId);
    if (opts.status) q = q.where('status', '=', opts.status);
    if (opts.channelId) q = q.where(sql<boolean>`metadata->>'channelId' = ${opts.channelId}`);
    return q.orderBy('created_at', 'desc').limit(opts.limit).offset(opts.offset).execute();
  },

  async listAttempts(deliveryId: string): Promise<DeliveryAttemptRow[]> {
    return db
      .selectFrom('webhook_delivery_attempts')
      .selectAll()
      .where('delivery_id', '=', deliveryId)
      .orderBy('created_at', 'desc')
      .execute();
  },
};

/**
 * A delivery as the API returns it, to every role: the address is cut to its
 * host (webhook URLs carry the credential), the request secrets the worker
 * needs are dropped and the stored texts are scrubbed.
 */
export function redactDeliveryForApi<T extends DeliveryRow | undefined>(row: T): T {
  if (!row) return row;
  const base = {
    ...row,
    url: reduceUrlToHost(row.url),
    last_error: redactText(row.last_error, deliverySecrets(row)),
  };
  const metadata = row.metadata as Record<string, unknown> | null;
  if (!metadata) return base as T;
  const { signingSecret: _s, headers: _h, ...safe } = metadata;
  // PagerDuty bodies carry the integration routing key, which is a credential.
  const payload = safe.payload;
  if (payload && typeof payload === 'object' && 'routing_key' in payload) {
    const { routing_key: _r, ...payloadSafe } = payload as Record<string, unknown>;
    safe.payload = payloadSafe;
  }
  return { ...base, metadata: safe } as T;
}

/** The attempts of a delivery with their texts scrubbed. */
export function redactAttemptsForApi(delivery: DeliveryRow, attempts: DeliveryAttemptRow[]): DeliveryAttemptRow[] {
  const secrets = deliverySecrets(delivery);
  return attempts.map((a) => ({
    ...a,
    error: redactText(a.error, secrets),
    response_excerpt: redactText(a.response_excerpt, secrets),
  }));
}
