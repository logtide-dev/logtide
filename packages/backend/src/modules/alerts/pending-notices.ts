import { sql, type Transaction } from 'kysely';
import { db } from '../../database/connection.js';
import type { Database } from '../../database/types.js';
import { alertNotificationJobKey } from '../../queue/jobs/alert-evaluation.js';
import type { AlertNotificationData, AlertResolvedNotificationData, AlertTriggeredResult } from './types.js';

/**
 * Notices of alert rules on their way to the queue (table alert_pending_notices).
 *
 * The transaction that marks a rule as notified saves the notice too, so it cannot be lost:
 * it is deleted once the queue has it (hand-over.ts), and what is left is offered again by the
 * following passes with the same job key. `offer_after` keeps others away while somebody is at it.
 */

export type AlertNotice = AlertTriggeredResult | AlertResolvedNotificationData;

/** How long a notice belongs to who saved or offered it last. Much longer than one hand over may take. */
export const LEASE_SECONDS = 120;
const lease = sql<Date>`now() + make_interval(secs => ${LEASE_SECONDS})`;

interface OfRule {
  id: string;
  organization_id: string;
}

/** Saves notices of a rule, in the transaction of the decision and in the order they must go out. */
export async function saveNotices(trx: Transaction<Database>, rule: OfRule, notices: AlertNotice[]): Promise<void> {
  if (notices.length === 0) return;
  await trx
    .insertInto('alert_pending_notices')
    .values(
      notices.map((notice) => ({
        organization_id: rule.organization_id,
        rule_id: rule.id,
        job_key: alertNotificationJobKey(notice),
        notice: JSON.stringify(notice),
        offer_after: lease,
      }))
    )
    .onConflict((oc) => oc.column('job_key').doNothing())
    .execute();
}

/** A rule that is off fires no more. What closes an alert stays. */
export async function dropFiringNotices(executor: Pick<typeof db, 'deleteFrom'>, rule: OfRule): Promise<void> {
  await executor
    .deleteFrom('alert_pending_notices')
    .where('organization_id', '=', rule.organization_id)
    .where('rule_id', '=', rule.id)
    .where(sql<boolean>`notice->>'kind' <> 'resolved'`)
    .execute();
}

const isRuleNotice = (data: AlertNotificationData | AlertResolvedNotificationData): data is AlertNotice =>
  data.kind === 'resolved' || (data.kind !== undefined && data.event_type !== 'sigma');

/**
 * At the start of a job: the queue has the notice, whether or not who offered it lived to note it.
 * Returns whether an earlier job already sent it. A failure here never stops a notice.
 */
export async function noticeArrived(data: AlertNotificationData | AlertResolvedNotificationData): Promise<boolean> {
  if (!isRuleNotice(data)) return false;
  try {
    await db
      .deleteFrom('alert_pending_notices')
      .where('organization_id', '=', data.organization_id)
      .where('job_key', '=', alertNotificationJobKey(data))
      .execute();
    if (data.kind === 'resolved') return false;
    const sent = await db
      .selectFrom('alert_history')
      .innerJoin('alert_rules', 'alert_rules.id', 'alert_history.rule_id')
      .select('alert_history.id')
      .where('alert_history.id', '=', data.historyId)
      .where('alert_rules.organization_id', '=', data.organization_id)
      .where('alert_history.notified', '=', true)
      // The column the table is split by: without it every chunk of a year is read.
      .where(sql<boolean>`alert_history.time > now() - interval '7 days'`)
      .executeTakeFirst();
    return sent !== undefined;
  } catch (error) {
    console.error(`[Alerts] Could not look up the pending notice of rule ${data.rule_id}:`, error);
    return false;
  }
}
