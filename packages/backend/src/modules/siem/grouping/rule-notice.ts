/**
 * The brake on the notices of a Sigma rule: at most one per cooldown, kept on
 * the rule in the database so that it holds with several workers and after a
 * restart. What it holds back is counted, shown on the rule and told in the
 * next notice. Notices of incidents have their own pace (notify.ts).
 */
import { sql } from 'kysely';
import { DEFAULT_NOTICE_COOLDOWN_SECONDS } from '@logtide/shared';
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
    const granted = options.always === true || last === null || now.getTime() - last >= cooldownMs;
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
 * Detections that opened one of these incidents, or joined it at once, when it
 * is critical: what a rule says about them never waits for its cooldown.
 */
export async function inNewCriticalIncident(
  organizationId: string,
  detectionIds: string[],
  openedIncidentIds: string[]
): Promise<Set<string>> {
  if (detectionIds.length === 0 || openedIncidentIds.length === 0) return new Set();
  const rows = await db
    .selectFrom('detection_events as d')
    .innerJoin('incidents as i', 'i.id', 'd.incident_id')
    .select('d.id')
    .where('d.organization_id', '=', organizationId)
    .where('i.organization_id', '=', organizationId)
    .where('d.id', '=', sql<string>`ANY(${detectionIds}::uuid[])`)
    .where('i.id', '=', sql<string>`ANY(${openedIncidentIds}::uuid[])`)
    .where('i.severity', '=', 'critical')
    .execute();
  return new Set(rows.map((r) => r.id));
}
