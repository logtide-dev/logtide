/**
 * The score computed in the database, for entities with more detections than
 * can be read: each rule's repeats are numbered there and summed by rule,
 * severity, hour of age and incident, so the answer grows with rules and hours
 * and nothing is cut. Same result as `scoreAt` on the same detections.
 */
import { sql, type Kysely } from 'kysely';
import type { IncidentStatus, Severity } from '@logtide/shared';
import type { Database } from '../../../database/types.js';
import {
  DISMISSED_AT,
  loadKeyFacts,
  loadResets,
  ownKeys,
  standingOf,
  type EntityRef,
  type Standing,
} from './history.js';
import { fileIntegrityOnly } from '../grouping/store.js';
import {
  FILE_CHANGE_RULE,
  HALF_LIFE_HOURS,
  HISTORY_HOURS,
  MAX_AGE_HOURS,
  POINTS,
  scoreOfTerms,
  type GroupedTerm,
} from './score.js';

/** Past this the database has not answered in time. */
export const GROUPED_TIMEOUT_MS = 5_000;
const HOUR_MS = 3_600_000;

export interface Term extends GroupedTerm {
  incidentId: string | null;
  /** In an incident about somebody else: shown, but not counted towards opening. */
  elsewhere: boolean;
  detections: number;
}

interface Asked {
  organizationId: string;
  projectId: string | null;
  entity: EntityRef;
  at: Date;
  /** Since when this type is scored. */
  since: Date;
  timeoutMs?: number;
  /** Also the detections that bring the most, this many of them. */
  top?: number;
}

export interface TopDetection {
  id: string;
  ruleId: string;
  severity: Severity;
  at: Date;
  repeat: number;
  /** Before the tactic multiplier. */
  value: number;
  incidentId: string | null;
}

export interface GroupedScore {
  standing: Standing;
  terms: Term[];
  shown: ReturnType<typeof scoreOfTerms>;
  opening: ReturnType<typeof scoreOfTerms> & { critical: boolean };
  top: TopDetection[];
}

const namesEntity = (entity: EntityRef) =>
  sql`d.entities @> ${JSON.stringify([{ type: entity.type, value: entity.value }])}::jsonb`;

const eligible = (asked: Asked) => sql`
  d.organization_id = ${asked.organizationId}
  AND ${asked.projectId === null ? sql`d.project_id IS NULL` : sql`d.project_id = ${asked.projectId}`}
  AND d.time > ${new Date(asked.at.getTime() - HISTORY_HOURS * HOUR_MS)}
  AND d.category = 'security' AND d.grouping_state IS NOT NULL
  AND (d.grouping_key IS NOT NULL OR d.incident_id IS NOT NULL)
  AND ${namesEntity(asked.entity)}`;

/** Incidents holding detections that are mainly about the entity. */
async function primaryIncidents(executor: Kysely<Database>, asked: Asked) {
  const { rows } = await sql<{
    id: string;
    status: IncidentStatus;
    source: string;
    created_at: Date;
    resolved_at: Date | null;
    merged: boolean;
    dismissed_at: Date | null;
  }>`
    SELECT i.id, i.status, i.source, i.created_at, i.resolved_at, i.merged_into_incident_id IS NOT NULL AS merged,
      ${DISMISSED_AT} AS dismissed_at
    FROM incidents i
    WHERE i.organization_id = ${asked.organizationId} AND i.id IN (
      SELECT d.incident_id FROM detection_events d
      WHERE ${eligible(asked)} AND d.incident_id IS NOT NULL
        AND d.primary_entity_type = ${asked.entity.type} AND d.primary_entity_value = ${asked.entity.value})
  `.execute(executor);
  return rows.map((r) => ({
    id: r.id,
    facts: {
      status: r.status,
      source: r.source,
      createdAt: new Date(r.created_at),
      resolvedAt: r.resolved_at ? new Date(r.resolved_at) : null,
      dismissedAt: r.dismissed_at ? new Date(r.dismissed_at) : null,
      merged: r.merged,
    },
  }));
}

/** The detections that count, each with its number in its rule. */
function counted(asked: Asked, standing: Standing) {
  const at = asked.at;
  const reset = standing.resets.reduce((last, r) => (r <= at ? Math.max(last, r.getTime()) : last), 0);
  const own = [...standing.own];
  const dismissed = Number.isFinite(standing.dismissed) ? new Date(standing.dismissed) : new Date(0);
  const muted = standing.mutes.length
    ? sql.join(
        standing.mutes.map(
          (m) => sql`(recorded > ${new Date(m.from)} AND recorded <= ${new Date(m.until)}
            ${m.ruleIds === null ? sql`` : sql`AND source = ANY(${m.ruleIds}::uuid[])`})`
        ),
        sql` OR `
      )
    : sql`false`;
  const points = sql.raw(
    `CASE d.severity ${Object.entries(POINTS)
      .map(([severity, value]) => `WHEN '${severity}' THEN ${value}`)
      .join(' ')} END`
  );
  // Times are cut to milliseconds, as the dates of the other calculation are.
  return sql`
    WITH base AS (
      SELECT d.id, date_trunc('milliseconds', d.time) AS recorded,
        date_trunc('milliseconds', least(coalesce(d.log_time, d.time), d.time)) AS t,
        d.severity, ${points} AS points,
        coalesce(d.sigma_rule_id, d.detector_id, d.external_rule_id) AS source,
        CASE WHEN ${fileIntegrityOnly('d')}
             THEN ${FILE_CHANGE_RULE}::text
             ELSE coalesce(d.sigma_rule_id, d.detector_id, d.external_rule_id)::text END AS rule,
        i.id AS incident_id, i.status, coalesce(d.mitre_tactics, '{}') AS tactics
      FROM detection_events d
      LEFT JOIN incidents i ON i.id = d.incident_id AND i.organization_id = ${asked.organizationId}
      WHERE ${eligible(asked)}
    ), numbered AS (
      SELECT *,
        row_number() OVER (PARTITION BY rule ORDER BY t, points DESC, id)
        - count(*) OVER (PARTITION BY rule ORDER BY t
            RANGE BETWEEN UNBOUNDED PRECEDING AND INTERVAL '7 days 1 millisecond' PRECEDING) AS repeat
      FROM base
      WHERE recorded > ${new Date(reset)} AND recorded <= ${at} AND t <= ${at}
    ), judged AS (
      SELECT *, (incident_id IS NOT NULL AND incident_id <> ALL(${own}::uuid[])) AS elsewhere FROM numbered
      WHERE t >= ${new Date(at.getTime() - MAX_AGE_HOURS * HOUR_MS)}
    ), kept AS (
      SELECT * FROM judged
      WHERE NOT (coalesce(status = 'false_positive', false) OR recorded <= ${dismissed} OR (${muted})
        OR (elsewhere AND status NOT IN ('open', 'investigating')))
    )`;
}

const ageOf = (at: Date) => sql`floor(extract(epoch FROM (${at}::timestamptz - t)) / 3600)::int`;

/** The query of the terms; also what EXPLAIN is asked about. */
export function termsQuery(asked: Asked, standing: Standing) {
  return sql<{
    rule: string;
    severity: Severity;
    age: number;
    incident_id: string | null;
    tactics: string[];
    elsewhere: boolean;
    n: number;
    inverse: number;
  }>`${counted(asked, standing)}
    SELECT rule, severity, ${ageOf(asked.at)} AS age, incident_id, tactics, elsewhere,
      count(*)::int AS n, sum(1::float8 / repeat) AS inverse
    FROM kept
    GROUP BY rule, severity, age, incident_id, tactics, elsewhere
  `;
}

function topQuery(asked: Asked, standing: Standing, limit: number) {
  return sql<{ id: string; rule: string; severity: Severity; t: Date; repeat: number; value: number; incident_id: string | null }>`
    ${counted(asked, standing)}
    SELECT id, rule, severity, t, repeat::int AS repeat, incident_id,
      points * power(0.5::float8, ${ageOf(asked.at)}::float8 / ${HALF_LIFE_HOURS}) / repeat AS value
    FROM kept
    ORDER BY value DESC, t, id
    LIMIT ${limit}
  `;
}

/** Null when the database did not answer in time. */
export async function groupedScore(executor: Kysely<Database>, asked: Asked): Promise<GroupedScore | null> {
  const read = async (trx: Kysely<Database>): Promise<GroupedScore> => {
    const timeout = String(asked.timeoutMs ?? GROUPED_TIMEOUT_MS);
    await sql`SELECT set_config('statement_timeout', ${timeout}, true)`.execute(trx);
    const primary = await primaryIncidents(trx, asked);
    const keys = await loadKeyFacts(trx, asked.organizationId, ownKeys(asked.entity));
    const manual = await loadResets(trx, asked.organizationId, [asked.entity]);
    const standing = standingOf(asked.projectId, asked.entity, primary, keys, manual, asked.since);
    const { rows } = await termsQuery(asked, standing).execute(trx);
    const top = asked.top ? (await topQuery(asked, standing, asked.top).execute(trx)).rows : [];
    await sql`SELECT set_config('statement_timeout', '0', true)`.execute(trx);
    const terms: Term[] = rows.map((r) => ({
      ruleId: r.rule,
      severity: r.severity,
      ageHours: r.age,
      inverse: r.inverse,
      tactics: r.tactics,
      incidentId: r.incident_id,
      elsewhere: r.elsewhere,
      detections: r.n,
    }));
    const mine = terms.filter((t) => !t.elsewhere);
    return {
      standing,
      terms,
      shown: scoreOfTerms(terms),
      opening: { ...scoreOfTerms(mine), critical: mine.some((t) => t.severity === 'critical') },
      top: top.map((r) => ({
        id: r.id,
        ruleId: r.rule,
        severity: r.severity,
        at: new Date(r.t),
        repeat: r.repeat,
        value: r.value,
        incidentId: r.incident_id,
      })),
    };
  };
  try {
    return executor.isTransaction ? await read(executor) : await executor.transaction().execute(read);
  } catch (error) {
    // query_canceled: the statement timeout.
    if ((error as { code?: string }).code === '57014') return null;
    throw error;
  }
}
