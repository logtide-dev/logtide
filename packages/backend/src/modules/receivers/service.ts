import crypto from 'crypto';
import { isDeepStrictEqual } from 'node:util';
import type { LogInput, ReceiverAdapterType, ReceiverFieldMapping, ReceiverIncidentSettings } from '@logtide/shared';
import { sql } from 'kysely';
import { db } from '../../database/connection.js';

export interface Receiver {
  id: string;
  projectId: string;
  name: string;
  adapterType: ReceiverAdapterType;
  fieldMapping: ReceiverFieldMapping | null;
  incidentSettings: ReceiverIncidentSettings | null;
  minLevel: number | null;
  enabled: boolean;
  createdAt: Date;
  lastReceivedAt: Date | null;
}

export interface IngestReceiver {
  id: string;
  projectId: string;
  organizationId: string;
  name: string;
  adapterType: ReceiverAdapterType;
  fieldMapping: ReceiverFieldMapping | null;
  incidentSettings: ReceiverIncidentSettings | null;
  minLevel: number | null;
  enabled: boolean;
  tokenHash: string;
}

export type ReceiverEventStatus = 'pending' | 'processed' | 'skipped' | 'failed';

export interface ReceiverEvent {
  id: string;
  receiverId: string;
  status: ReceiverEventStatus;
  rawPayload: Record<string, unknown>;
  normalized: unknown | null;
  error: string | null;
  receivedAt: Date;
}

export interface EventWithReceiver extends IngestReceiver {
  eventId: string;
  status: ReceiverEventStatus;
  rawPayload: Record<string, unknown>;
  /** What went wrong, or for a pending event the note of its last attempt. */
  error: string | null;
  receivedAt: Date;
}

export interface PendingEvent {
  id: string;
  receiverId: string;
  error: string | null;
  receivedAt: Date;
}

export interface CreateReceiverInput {
  projectId: string;
  name: string;
  adapterType: ReceiverAdapterType;
  fieldMapping?: ReceiverFieldMapping | null;
  incidentSettings?: ReceiverIncidentSettings | null;
  minLevel?: number | null;
}

export class ReceiversService {
  /** Finished events kept for the UI. */
  static readonly MAX_EVENTS_PER_RECEIVER = 100;
  /** Events waiting to be processed, which are never pruned: past this the endpoint refuses new ones. */
  static readonly MAX_PENDING_PER_RECEIVER = 1_000;

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  generateToken(): string {
    return `lr_${crypto.randomBytes(32).toString('hex')}`;
  }

  /** Timing-safe comparison of a presented token against the stored hash. */
  tokenMatches(token: string, tokenHash: string): boolean {
    const presented = Buffer.from(this.hashToken(token), 'hex');
    const stored = Buffer.from(tokenHash, 'hex');
    return presented.length === stored.length && crypto.timingSafeEqual(presented, stored);
  }

  async createReceiver(input: CreateReceiverInput): Promise<{ id: string; token: string }> {
    const token = this.generateToken();
    const result = await db
      .insertInto('receivers')
      .values({
        project_id: input.projectId,
        name: input.name,
        adapter_type: input.adapterType,
        token_hash: this.hashToken(token),
        field_mapping: input.fieldMapping ?? null,
        incident_settings: input.incidentSettings ? JSON.stringify(input.incidentSettings) : null,
        min_level: input.minLevel ?? null,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();
    return { id: result.id, token };
  }

  async listReceivers(projectId: string): Promise<Receiver[]> {
    const rows = await db
      .selectFrom('receivers')
      .select([
        'id',
        'project_id',
        'name',
        'adapter_type',
        'field_mapping',
        'incident_settings',
        'min_level',
        'enabled',
        'created_at',
        'last_received_at',
      ])
      .where('project_id', '=', projectId)
      .orderBy('created_at', 'desc')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      name: r.name,
      adapterType: r.adapter_type as ReceiverAdapterType,
      fieldMapping: (r.field_mapping as ReceiverFieldMapping | null) ?? null,
      incidentSettings: (r.incident_settings as ReceiverIncidentSettings | null) ?? null,
      minLevel: r.min_level,
      enabled: r.enabled,
      createdAt: new Date(r.created_at),
      lastReceivedAt: r.last_received_at ? new Date(r.last_received_at) : null,
    }));
  }

  async getReceiver(
    id: string,
    projectId: string
  ): Promise<{ name: string; adapterType: ReceiverAdapterType; fieldMapping: ReceiverFieldMapping | null } | null> {
    const row = await db
      .selectFrom('receivers')
      .select(['name', 'adapter_type', 'field_mapping'])
      .where('id', '=', id)
      .where('project_id', '=', projectId)
      .executeTakeFirst();
    return row
      ? {
          name: row.name,
          adapterType: row.adapter_type as ReceiverAdapterType,
          fieldMapping: (row.field_mapping as ReceiverFieldMapping | null) ?? null,
        }
      : null;
  }

  /**
   * updateReceiver, refused when the name or mapping the caller was looking at
   * (`expected`) are not what is stored any more.
   */
  async editReceiver(
    id: string,
    projectId: string,
    patch: {
      name?: string;
      enabled?: boolean;
      fieldMapping?: ReceiverFieldMapping | null;
      incidentSettings?: ReceiverIncidentSettings | null;
      minLevel?: number | null;
    },
    expected?: { name?: string; fieldMapping?: unknown; incidentSettings?: unknown; minLevel?: number | null }
  ): Promise<
    | { status: 'updated' }
    | { status: 'not_found' }
    | {
        status: 'changed';
        current: {
          name: string;
          fieldMapping: ReceiverFieldMapping | null;
          incidentSettings: ReceiverIncidentSettings | null;
          minLevel: number | null;
        };
      }
  > {
    return db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('receivers')
        .select(['name', 'field_mapping', 'incident_settings', 'min_level'])
        .where('id', '=', id)
        .where('project_id', '=', projectId)
        .forUpdate()
        .executeTakeFirst();
      if (!row) return { status: 'not_found' as const };
      const current = {
        name: row.name,
        fieldMapping: (row.field_mapping as ReceiverFieldMapping | null) ?? null,
        incidentSettings: (row.incident_settings as ReceiverIncidentSettings | null) ?? null,
        minLevel: row.min_level ?? null,
      };
      if (
        (expected?.name !== undefined && expected.name !== current.name) ||
        (expected?.fieldMapping !== undefined && !isDeepStrictEqual(expected.fieldMapping, current.fieldMapping)) ||
        (expected?.incidentSettings !== undefined &&
          !isDeepStrictEqual(expected.incidentSettings, current.incidentSettings)) ||
        (expected?.minLevel !== undefined && expected.minLevel !== current.minLevel)
      ) {
        return { status: 'changed' as const, current };
      }
      await trx
        .updateTable('receivers')
        .set({
          ...(patch.name !== undefined && { name: patch.name }),
          ...(patch.enabled !== undefined && { enabled: patch.enabled }),
          ...(patch.fieldMapping !== undefined && { field_mapping: patch.fieldMapping }),
          ...(patch.incidentSettings !== undefined && {
            incident_settings: patch.incidentSettings ? JSON.stringify(patch.incidentSettings) : null,
          }),
          ...(patch.minLevel !== undefined && { min_level: patch.minLevel }),
        })
        .where('id', '=', id)
        .where('project_id', '=', projectId)
        .execute();
      return { status: 'updated' as const };
    });
  }

  /** The stored payload of one event of a receiver. The caller has checked the receiver's project. */
  async getEventPayload(
    receiverId: string,
    eventId: string
  ): Promise<{ rawPayload: Record<string, unknown>; receivedAt: Date } | null> {
    const row = await db
      .selectFrom('receiver_events')
      .select(['raw_payload', 'received_at'])
      .where('id', '=', eventId)
      .where('receiver_id', '=', receiverId)
      .executeTakeFirst();
    return row
      ? { rawPayload: row.raw_payload as Record<string, unknown>, receivedAt: new Date(row.received_at) }
      : null;
  }

  async updateReceiver(
    id: string,
    projectId: string,
    patch: {
      name?: string;
      enabled?: boolean;
      fieldMapping?: ReceiverFieldMapping | null;
      incidentSettings?: ReceiverIncidentSettings | null;
      minLevel?: number | null;
    }
  ): Promise<boolean> {
    const values: Record<string, unknown> = {};
    if (patch.minLevel !== undefined) values.min_level = patch.minLevel;
    if (patch.name !== undefined) values.name = patch.name;
    if (patch.enabled !== undefined) values.enabled = patch.enabled;
    if (patch.fieldMapping !== undefined) values.field_mapping = patch.fieldMapping;
    if (patch.incidentSettings !== undefined) {
      values.incident_settings = patch.incidentSettings ? JSON.stringify(patch.incidentSettings) : null;
    }
    if (Object.keys(values).length === 0) return false;
    const result = await db
      .updateTable('receivers')
      .set(values)
      .where('id', '=', id)
      .where('project_id', '=', projectId)
      .executeTakeFirst();
    return Number(result.numUpdatedRows || 0) > 0;
  }

  async deleteReceiver(id: string, projectId: string): Promise<boolean> {
    const result = await db
      .deleteFrom('receivers')
      .where('id', '=', id)
      .where('project_id', '=', projectId)
      .executeTakeFirst();
    return Number(result.numDeletedRows || 0) > 0;
  }

  /** Count receivers across all projects of an organization (capability limit input). */
  async countReceiversForOrg(organizationId: string): Promise<number> {
    const row = await db
      .selectFrom('receivers')
      .innerJoin('projects', 'projects.id', 'receivers.project_id')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('projects.organization_id', '=', organizationId)
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  /** Load a receiver for the public ingest endpoint (org derived via projects join). */
  async getReceiverForIngest(receiverId: string): Promise<IngestReceiver | null> {
    const row = await db
      .selectFrom('receivers')
      .innerJoin('projects', 'projects.id', 'receivers.project_id')
      .select([
        'receivers.id',
        'receivers.project_id',
        'receivers.name',
        'receivers.adapter_type',
        'receivers.field_mapping',
        'receivers.incident_settings',
        'receivers.min_level',
        'receivers.enabled',
        'receivers.token_hash',
        'projects.organization_id',
      ])
      .where('receivers.id', '=', receiverId)
      .where('projects.deleted_at', 'is', null)
      .executeTakeFirst();
    if (!row) return null;
    return {
      id: row.id,
      projectId: row.project_id,
      organizationId: row.organization_id,
      name: row.name,
      adapterType: row.adapter_type as ReceiverAdapterType,
      fieldMapping: (row.field_mapping as ReceiverFieldMapping | null) ?? null,
      incidentSettings: (row.incident_settings as ReceiverIncidentSettings | null) ?? null,
      minLevel: row.min_level,
      enabled: row.enabled,
      tokenHash: row.token_hash,
    };
  }

  async recordEvent(receiverId: string, rawPayload: Record<string, unknown>): Promise<string> {
    const result = await db
      .insertInto('receiver_events')
      .values({ receiver_id: receiverId, status: 'pending', raw_payload: rawPayload })
      .returning(['id'])
      .executeTakeFirstOrThrow();
    return result.id;
  }

  /** Counts up to the limit only. */
  async hasTooManyPending(receiverId: string, limit = ReceiversService.MAX_PENDING_PER_RECEIVER): Promise<boolean> {
    const rows = await db
      .selectFrom('receiver_events')
      .select('id')
      .where('receiver_id', '=', receiverId)
      .where('status', '=', 'pending')
      .limit(limit)
      .execute();
    return rows.length >= limit;
  }

  /** The events of every receiver that wait to be processed, oldest first. */
  async listPendingEvents(limit: number): Promise<PendingEvent[]> {
    const rows = await db
      .selectFrom('receiver_events')
      .select(['id', 'receiver_id', 'error', 'received_at'])
      .where('status', '=', 'pending')
      .orderBy('received_at', 'asc')
      .limit(limit)
      .execute();
    return rows.map((r) => ({ id: r.id, receiverId: r.receiver_id, error: r.error, receivedAt: new Date(r.received_at) }));
  }

  /**
   * Whether a pending event that arrived before this one, and is not among
   * `together`, is the same Wazuh alert (manager, id and timestamp).
   */
  async hasEarlierCopy(event: EventWithReceiver, together: string[]): Promise<boolean> {
    const { id, timestamp, manager } = event.rawPayload as { id?: unknown; timestamp?: unknown; manager?: { name?: unknown } };
    const own = db.selectFrom('receiver_events').select('received_at').where('id', '=', event.eventId);
    const earlier = await db
      .selectFrom('receiver_events')
      .select('id')
      .where('receiver_id', '=', event.id)
      .where('status', '=', 'pending')
      .where('id', 'not in', together)
      .where((eb) =>
        eb.or([eb('received_at', '<', own), eb.and([eb('received_at', '=', own), eb('id', '<', event.eventId)])])
      )
      .where(sql<boolean>`raw_payload->>'id' = ${String(id)}`)
      .where(sql<boolean>`raw_payload->>'timestamp' = ${String(timestamp)}`)
      .where(sql<boolean>`coalesce(raw_payload->'manager'->>'name', '') = ${typeof manager?.name === 'string' ? manager.name : ''}`)
      .limit(1)
      .executeTakeFirst();
    return earlier !== undefined;
  }

  /**
   * Replaces the note of a pending event. False when the event is not pending
   * any more, or its note is not `previous`: someone else took it.
   */
  async notePending(eventId: string, previous: string | null, note: string): Promise<boolean> {
    const result = await db
      .updateTable('receiver_events')
      .set({ error: note })
      .where('id', '=', eventId)
      .where('status', '=', 'pending')
      .where((eb) => (previous === null ? eb('error', 'is', null) : eb('error', '=', previous)))
      .executeTakeFirst();
    return Number(result.numUpdatedRows || 0) > 0;
  }

  async getEventWithReceiver(eventId: string): Promise<EventWithReceiver | null> {
    const row = await db
      .selectFrom('receiver_events')
      .innerJoin('receivers', 'receivers.id', 'receiver_events.receiver_id')
      .innerJoin('projects', 'projects.id', 'receivers.project_id')
      .select([
        'receiver_events.id as event_id',
        'receiver_events.status',
        'receiver_events.raw_payload',
        'receiver_events.error',
        'receiver_events.received_at',
        'receivers.id',
        'receivers.project_id',
        'receivers.name',
        'receivers.adapter_type',
        'receivers.field_mapping',
        'receivers.incident_settings',
        'receivers.min_level',
        'receivers.enabled',
        'receivers.token_hash',
        'projects.organization_id',
      ])
      .where('receiver_events.id', '=', eventId)
      .where('projects.deleted_at', 'is', null)
      .executeTakeFirst();
    if (!row) return null;
    return {
      eventId: row.event_id,
      status: row.status as ReceiverEventStatus,
      rawPayload: row.raw_payload as Record<string, unknown>,
      error: row.error,
      receivedAt: new Date(row.received_at),
      id: row.id,
      projectId: row.project_id,
      organizationId: row.organization_id,
      name: row.name,
      adapterType: row.adapter_type as ReceiverAdapterType,
      fieldMapping: (row.field_mapping as ReceiverFieldMapping | null) ?? null,
      incidentSettings: (row.incident_settings as ReceiverIncidentSettings | null) ?? null,
      minLevel: row.min_level,
      enabled: row.enabled,
      tokenHash: row.token_hash,
    };
  }

  async completeEvent(
    eventId: string,
    outcome: {
      status: Exclude<ReceiverEventStatus, 'pending'>;
      normalized?: LogInput[] | null;
      error?: string | null;
    }
  ): Promise<void> {
    await db
      .updateTable('receiver_events')
      .set({
        status: outcome.status,
        // JSON.stringify because the pg driver would serialize a JS array root
        // as a Postgres array literal, which is invalid for JSONB.
        normalized: outcome.normalized != null ? JSON.stringify(outcome.normalized) : null,
        error: outcome.error ?? null,
      })
      .where('id', '=', eventId)
      .execute();
  }

  async listEvents(receiverId: string, limit = 50): Promise<ReceiverEvent[]> {
    const rows = await db
      .selectFrom('receiver_events')
      .select(['id', 'receiver_id', 'status', 'raw_payload', 'normalized', 'error', 'received_at'])
      .where('receiver_id', '=', receiverId)
      .orderBy('received_at', 'desc')
      .limit(limit)
      .execute();
    return rows.map((r) => ({
      id: r.id,
      receiverId: r.receiver_id,
      status: r.status as ReceiverEventStatus,
      rawPayload: r.raw_payload as Record<string, unknown>,
      normalized: r.normalized ?? null,
      error: r.error,
      receivedAt: new Date(r.received_at),
    }));
  }

  async touchLastReceived(receiverId: string): Promise<void> {
    // tenant-scope-ok: receiverId comes from a token-authenticated ingest request or a receiver row already loaded with its project join
    await db
      .updateTable('receivers')
      .set({ last_received_at: new Date() })
      .where('id', '=', receiverId)
      .execute();
  }

  /** Keep only the newest `keep` finished events for a receiver. A pending one still has to be stored. */
  async pruneEvents(receiverId: string, keep = ReceiversService.MAX_EVENTS_PER_RECEIVER): Promise<void> {
    await db
      .deleteFrom('receiver_events')
      .where('receiver_id', '=', receiverId)
      .where('status', '!=', 'pending')
      .where('id', 'not in', (eb) =>
        eb
          .selectFrom('receiver_events')
          .select('id')
          .where('receiver_id', '=', receiverId)
          .where('status', '!=', 'pending')
          .orderBy('received_at', 'desc')
          .limit(keep)
      )
      .execute();
  }
}

export const receiversService = new ReceiversService();
