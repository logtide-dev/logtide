/**
 * The brake on the notices of a Sigma rule: at most one per cooldown, kept on
 * the rule in the database so that it holds with several workers and after a
 * restart. What it holds back is counted, shown on the rule and told in the
 * next notice. Notices of incidents have their own pace (notify.ts).
 */
import { sql } from 'kysely';
import { DEFAULT_NOTICE_COOLDOWN_SECONDS, SEVERITIES } from '@logtide/shared';
import { db } from '../../../database/connection.js';

export interface RuleNoticeTurn {
  /** False while the cooldown runs: the notice is counted as held back. */
  granted: boolean;
  /** Notices held back since the last one that went out. */
  held: number;
}

/**
 * Takes the turn to notify about a rule. `always` passes the cooldown and
 * starts it again. The row lock makes two workers take turns.
 */
export async function claimRuleNotice(
  organizationId: string,
  ruleId: string,
  now: Date,
  options: { always?: boolean } = {}
): Promise<RuleNoticeTurn> {
  return db.transaction().execute(async (trx) => {
    const rule = await trx
      .selectFrom('sigma_rules as r')
      .leftJoin('sigma_rule_overrides as o', 'o.sigma_rule_id', 'r.id')
      .select([
        'r.last_notified_at',
        'r.notices_held',
        // What was tuned on a synced rule replaces the rule's.
        sql<number | null>`COALESCE(o.notice_cooldown_seconds, r.notice_cooldown_seconds)`.as('cooldown'),
      ])
      .where('r.id', '=', ruleId)
      .where('r.organization_id', '=', organizationId)
      .forUpdate('r')
      .executeTakeFirst();
    if (!rule) return { granted: false, held: 0 };

    const cooldownMs = (rule.cooldown ?? DEFAULT_NOTICE_COOLDOWN_SECONDS) * 1000;
    const last = rule.last_notified_at ? new Date(rule.last_notified_at).getTime() : null;
    // 0 holds nothing, whatever the clock of another worker wrote.
    const granted = options.always === true || cooldownMs === 0 || last === null || now.getTime() - last >= cooldownMs;
    await trx
      .updateTable('sigma_rules')
      .set(
        granted
          ? { last_notified_at: now, notices_held: 0 }
          : { notices_held: sql<number>`notices_held + 1`, last_notice_held_at: now }
      )
      .where('id', '=', ruleId)
      .where('organization_id', '=', organizationId)
      .execute();
    return { granted, held: granted ? Number(rule.notices_held) : 0 };
  });
}

/** Gives the turn back, with its count, when the notice could not be queued. */
export async function releaseRuleNotice(
  organizationId: string,
  ruleId: string,
  now: Date,
  turn: RuleNoticeTurn
): Promise<void> {
  await db
    .updateTable('sigma_rules')
    .set({ last_notified_at: null, notices_held: sql<number>`notices_held + ${turn.held}` })
    .where('id', '=', ruleId)
    .where('organization_id', '=', organizationId)
    .where('last_notified_at', '=', now)
    .execute();
}

/**
 * Detections whose notice never waits for the cooldown of their rule: critical
 * ones that no incident tells about, the first critical ones of a rule in an
 * incident, the first ones as severe as their incident (they opened it or
 * raised it), and all those of a critical incident that just opened. What
 * follows can wait: it is counted, and the channels of the rule have heard of
 * that incident.
 */
export async function urgentDetections(
  organizationId: string,
  detectionIds: string[],
  openedIncidentIds: string[]
): Promise<Set<string>> {
  if (detectionIds.length === 0) return new Set();
  const { rows } = await sql<{ id: string }>`
    SELECT d.id
    FROM detection_events d
    LEFT JOIN incidents i ON i.id = d.incident_id AND i.organization_id = ${organizationId}
    WHERE d.organization_id = ${organizationId}
      AND d.id = ANY(${detectionIds}::uuid[])
      AND CASE
        WHEN i.id IS NULL THEN d.severity = 'critical'
        WHEN i.id = ANY(${openedIncidentIds}::uuid[]) THEN i.severity = 'critical' OR d.severity = 'critical'
        WHEN d.severity <> 'critical' AND d.severity <> i.severity THEN false
        ELSE NOT EXISTS (
          SELECT 1 FROM detection_events o
          WHERE o.incident_id = i.id
            AND o.organization_id = ${organizationId}
            AND o.time < d.time
            AND NOT o.id = ANY(${detectionIds}::uuid[])
            AND CASE
              WHEN d.severity = 'critical' THEN o.severity = 'critical' AND o.sigma_rule_id = d.sigma_rule_id
              ELSE array_position(${[...SEVERITIES]}::text[], o.severity::text) <= array_position(${[...SEVERITIES]}::text[], d.severity::text)
            END
        )
      END`.execute(db);
  return new Set(rows.map((r) => r.id));
}
