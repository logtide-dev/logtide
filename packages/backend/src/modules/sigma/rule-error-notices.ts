/**
 * Tells owners and admins that a rule could not be evaluated on real logs: at
 * most one notice a day for each rule. Every query carries the organization id.
 */

import { sql } from 'kysely';
import { db } from '../../database/connection.js';

const KIND = 'sigma_rule_not_evaluated';

export async function noticeRuleErrors(
  organizationId: string,
  ruleId: string,
  logs: number,
  reason: string,
  /** Set when the rule was already being held back before these logs. */
  heldSince?: Date
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    // Two jobs reporting the same rule at once must not both write it.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`siem:rule-error:${ruleId}`}, 0))`.execute(trx);
    const told = await trx
      .selectFrom('notifications')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where(sql<boolean>`metadata->>'kind' = ${KIND} AND metadata->>'ruleId' = ${ruleId}`)
      .where('created_at', '>', sql<Date>`now() - interval '24 hours'`)
      .limit(1)
      .executeTakeFirst();
    if (told) return;

    const rule = await trx
      .selectFrom('sigma_rules')
      .select(['title', 'eval_error_count'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', ruleId)
      .executeTakeFirst();
    const admins = await trx
      .selectFrom('organization_members')
      .select('user_id')
      .where('organization_id', '=', organizationId)
      .where('role', 'in', ['owner', 'admin'])
      .execute();
    if (!rule || admins.length === 0) return;

    const total = Number(rule.eval_error_count);
    const some = `${logs} ${logs === 1 ? 'log' : 'logs'} just now`;
    const message =
      (heldSince
        ? `"${rule.title}" is still being held back, since ${heldSince.toISOString().slice(0, 16).replace('T', ' ')} UTC. ` +
          `It was not evaluated on ${some}`
        : `"${rule.title}" could not be evaluated on ${some}`) +
      `${total > logs ? ` (${total} since it was last changed)` : ''}. ` +
      `It may have missed detections there. ${reason}`;
    await trx
      .insertInto('notifications')
      .values(
        admins.map((a) => ({
          user_id: a.user_id,
          type: 'system' as const,
          title: 'A detection rule could not be evaluated',
          message,
          organization_id: organizationId,
          project_id: null,
          metadata: { kind: KIND, ruleId, logs, link: `/dashboard/security/rules/${ruleId}` },
        }))
      )
      .execute();
  });
}
