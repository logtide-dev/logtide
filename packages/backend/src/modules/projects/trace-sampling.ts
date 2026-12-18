/**
 * Trace sampling setting of a project: the rate as the ingest path reads it
 * (cached), the change made by an admin and the counters shown next to it.
 * The keep or drop decision itself is in traces/trace-sampling.ts.
 */

import { sql } from 'kysely';
import { config } from '../../config/index.js';
import { db } from '../../database/connection.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long the ingest path reuses the project it read. A change made in this
 * process applies at once; other backend processes follow within this time.
 */
export const INGEST_PROJECT_TTL_MS = 10_000;

/** What span ingestion needs to know about a project. */
export interface IngestProject {
  organizationId: string;
  /** Percent of the traces to store, 0.1 to 100. */
  traceSampleRate: number;
}

export interface TraceSamplingInfo {
  rate: number;
  storedSpans7d: number;
  sampledOutSpans7d: number;
  sampledOutSpans24h: number;
  /** False when usage metering is off: stored spans are not counted then, `storedSpans7d` is 0. */
  meteringEnabled: boolean;
}

const ingestProjects = new Map<string, { expiresAt: number; value: IngestProject }>();
/** Counts the changes, so that a read started before one is not cached after it. */
let changes = 0;
/** The last lookup failed: the failure is logged once, not per request. */
let lookupFailing = false;

export function clearIngestProjectCache(): void {
  changes++;
  lookupFailing = false;
  ingestProjects.clear();
}

/**
 * The project of an ingest request, null when it does not exist (never cached).
 * When the database does not answer, spans are not refused because of the rate:
 * the expired entry is used for another lifetime, and without one every span is
 * kept for `organizationId`, the organization of the API key.
 */
export async function getIngestProject(
  projectId: string,
  now: number = Date.now(),
  organizationId?: string,
): Promise<IngestProject | null> {
  const cached = ingestProjects.get(projectId);
  if (cached && now < cached.expiresAt) return cached.value;

  const seen = changes;
  let row;
  try {
    row = await db
      .selectFrom('projects')
      .select(['organization_id', 'trace_sample_rate'])
      .where('id', '=', projectId)
      .executeTakeFirst();
  } catch (err) {
    if (!cached && !organizationId) throw err;
    if (!lookupFailing) {
      lookupFailing = true;
      console.error('[Traces] Sampling rate lookup failed, using the last known rates (100 percent without one):', err);
    }
    if (!cached) return { organizationId: organizationId!, traceSampleRate: 100 };
    if (seen === changes) cached.expiresAt = now + INGEST_PROJECT_TTL_MS;
    return cached.value;
  }
  lookupFailing = false;
  if (!row) {
    ingestProjects.delete(projectId);
    return null;
  }
  const value = { organizationId: row.organization_id, traceSampleRate: Number(row.trace_sample_rate) };
  if (seen === changes) ingestProjects.set(projectId, { expiresAt: now + INGEST_PROJECT_TTL_MS, value });
  return value;
}

/**
 * Stores a new rate and returns the one it replaces, null when the project is
 * not there or is deleted. The caller has checked the role and the range.
 */
export async function setTraceSampleRate(
  organizationId: string,
  projectId: string,
  rate: number,
): Promise<{ from: number; to: number } | null> {
  const result = await db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom('projects')
      .select('trace_sample_rate')
      .where('id', '=', projectId)
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!row) return null;
    const from = Number(row.trace_sample_rate);
    if (from === rate) return { from, to: rate };
    const updated = await trx
      .updateTable('projects')
      .set({ trace_sample_rate: rate, updated_at: new Date() })
      .where('id', '=', projectId)
      .where('organization_id', '=', organizationId)
      .returning('trace_sample_rate')
      .executeTakeFirstOrThrow();
    return { from, to: Number(updated.trace_sample_rate) };
  });
  changes++;
  ingestProjects.delete(projectId);
  return result;
}

/** The rate with the spans stored and sampled out lately, from the metering counters. */
export async function getTraceSamplingInfo(
  organizationId: string,
  projectId: string,
  rate: number,
): Promise<TraceSamplingInfo> {
  const now = Date.now();
  const result = await sql<{ stored7d: number; sampled7d: number; sampled24h: number }>`
    SELECT
      COALESCE(SUM(quantity) FILTER (WHERE type = 'spans.ingested'), 0)::float8 AS stored7d,
      COALESCE(SUM(quantity) FILTER (WHERE type = 'ingestion.spans_sampled_out'), 0)::float8 AS sampled7d,
      COALESCE(SUM(quantity) FILTER (
        WHERE type = 'ingestion.spans_sampled_out' AND time >= ${new Date(now - DAY_MS)}
      ), 0)::float8 AS sampled24h
    FROM metering_events
    WHERE organization_id = ${organizationId}
      AND project_id = ${projectId}
      AND type IN ('spans.ingested', 'ingestion.spans_sampled_out')
      AND time >= ${new Date(now - 7 * DAY_MS)}
  `.execute(db);
  const row = result.rows[0];
  return {
    rate,
    storedSpans7d: Number(row?.stored7d ?? 0),
    sampledOutSpans7d: Number(row?.sampled7d ?? 0),
    sampledOutSpans24h: Number(row?.sampled24h ?? 0),
    meteringEnabled: config.METERING_ENABLED,
  };
}
