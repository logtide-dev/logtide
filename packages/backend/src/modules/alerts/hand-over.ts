import { sql, type Selectable } from 'kysely';
import { db } from '../../database/connection.js';
import type { AlertRulesTable } from '../../database/types.js';
import { alertNotificationJobKey } from '../../queue/jobs/alert-evaluation.js';
import { whileRuleEnabled } from './metric-evaluator.js';
import { dropFiringNotices, LEASE_SECONDS, type AlertNotice } from './pending-notices.js';
import { evaluationsStopped, untilHandedOver } from './query-limit.js';
import { lockLiveProject } from './span-evaluator.js';
import type { AlertEvaluationResult } from './types.js';

/**
 * Brings saved notices (pending-notices.ts) to the queue. One way for every rule kind, for
 * triggers and resolves, for new ones and for those a crash or a refusal left behind:
 *
 * - the notices of a rule go one at a time and in order, or a resolve could overtake its trigger
 *   and leave a page open: after one that is not accepted the later ones wait;
 * - one is deleted as soon as the queue has it;
 * - triggers go only while the rule is on, under a share lock: what a disable queues comes after them.
 */

export type DeliverAlertResults = (results: AlertEvaluationResult[]) => Promise<void>;
export type NoticeRule = Pick<Selectable<AlertRulesTable>, 'id' | 'organization_id' | 'project_id' | 'alert_type'>;

/** `late`: the queue did not answer in time. The client may still hold the job and send it. */
export type HandOverOutcome = 'accepted' | 'refused' | 'late';

export interface Claimed {
  /** Reserved for the caller, in order. */
  take: AlertNotice[];
  /** Keys of the caller that are not saved any more. */
  missing: string[];
}

/** Where notices are kept. The database in production, memory in the simulation of the tests. */
export interface NoticeStore {
  /** Runs `offer`; its argument says whether triggers of the rule may go. */
  whileLive<T>(rule: NoticeRule, offer: (mayFire: boolean) => Promise<T>): Promise<T>;
  /** Reserves what may be offered now, see `offerable`, and gives back what is `mine` behind it. Without `mayFire` triggers are dropped. */
  claim(rule: NoticeRule, mine: string[], mayFire: boolean): Promise<Claimed>;
  accepted(rule: NoticeRule, key: string): Promise<void>;
  /** Not accepted: anybody may offer them again. */
  release(rule: NoticeRule, keys: string[]): Promise<void>;
  /** Rules with notices left behind: span rules, or all the others. Those of deleted owners are dropped. */
  leftBehind(span: boolean): Promise<NoticeRule[]>;
}

/** The first ones of a rule, up to one that somebody else is offering right now. */
export function offerable<T extends { key: string; leased: boolean }>(saved: T[], mine: string[]): T[] {
  const blocked = saved.findIndex((row) => row.leased && !mine.includes(row.key));
  return blocked < 0 ? saved : saved.slice(0, blocked);
}

/** How long the hand over of one rule may keep the rule and the project locked. */
const HAND_OVER_LIMIT_MS = 10_000;

/**
 * `deliver`, waited for at most `timeoutMs`. With the queue down the client keeps
 * the jobs and sends them when it is back, without a time limit of its own.
 * Returns whether the queue answered in time; rejects when it refused.
 */
async function deliverInTime(
  rule: Pick<NoticeRule, 'id'>,
  results: AlertEvaluationResult[],
  deliver: DeliverAlertResults,
  timeoutMs: number
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    const handedOver = deliver(results);
    if ((await Promise.race([handedOver, timeout])) === 'timeout') {
      console.error(`[Alerts] The queue did not take a notification of rule ${rule.id} in time`);
      handedOver.catch((err) => console.error(`[Alerts] Late hand over failed for rule ${rule.id}:`, err));
      return false;
    }
    return true;
  } finally {
    clearTimeout(timer);
  }
}

/** Offers what is saved for a rule; `fresh` are the notices the caller has just saved. */
export function handOver(
  store: NoticeStore,
  rule: NoticeRule,
  fresh: AlertNotice[],
  deliver: DeliverAlertResults,
  limitMs: number = HAND_OVER_LIMIT_MS
): Promise<HandOverOutcome> {
  // The caller's copy also knows the incident, which is opened after the notice was saved.
  const mine = new Map(fresh.map((notice) => [alertNotificationJobKey(notice), notice]));
  return store.whileLive(rule, async (mayFire) => {
    const until = performance.now() + limitMs;
    const { take, missing } = await store.claim(rule, [...mine.keys()], mayFire);
    const offers = take.map((saved) => {
      const key = alertNotificationJobKey(saved);
      return { key, notice: mine.get(key) ?? saved };
    });
    // The rule was deleted a moment ago, and its notices with it: what closes an alert still goes.
    for (const key of missing) if (mine.get(key)?.kind === 'resolved') offers.push({ key, notice: mine.get(key)! });

    for (const [i, { key, notice }] of offers.entries()) {
      const left = until - performance.now();
      const send = async (results: AlertEvaluationResult[]) => {
        await deliver(results);
        // Still saved, it is offered once more later, with the same key.
        await store.accepted(rule, key).catch((err) => console.error(`[Alerts] Could not clear a sent notice of rule ${rule.id}:`, err));
      };
      let outcome: HandOverOutcome = 'late';
      try {
        if (left > 0 && (await deliverInTime(rule, [notice], send, left))) continue;
      } catch (err) {
        console.error(`[Alerts] The queue refused a notification of rule ${rule.id}, trying again in a minute:`, err);
        outcome = 'refused';
      }
      // One the queue has not answered about stays reserved: it may still arrive.
      const back = offers.slice(outcome === 'late' && left > 0 ? i + 1 : i).map((offer) => offer.key);
      if (back.length > 0) await store.release(rule, back);
      return outcome;
    }
    return 'accepted';
  });
}

/** After this long, or this many failures, the rest waits for the next pass. */
const LEFTOVERS_LIMIT_MS = 20_000;
const LEFTOVERS_FAILURES = 3;
const LEFTOVER_RULES = 100;

/** Offers what earlier passes, of any worker, could not bring to the queue. Never rejects. */
export async function offerLeftovers(
  store: NoticeStore,
  span: boolean,
  deliver: DeliverAlertResults,
  inPlace: <T>(work: () => Promise<T>) => Promise<T> = (work) => work()
): Promise<void> {
  const until = performance.now() + LEFTOVERS_LIMIT_MS;
  let failures = 0;
  try {
    for (const rule of await inPlace(() => store.leftBehind(span))) {
      if (evaluationsStopped() || performance.now() >= until) return;
      const outcome = await untilHandedOver(() => inPlace(() => handOver(store, rule, [], deliver))).catch((err) => {
        console.error(`[Alerts] Left notices of rule ${rule.id} wait for the next pass:`, err);
        return 'refused' as const;
      });
      if (outcome === 'late' || (outcome === 'refused' && ++failures >= LEFTOVERS_FAILURES)) return;
    }
  } catch (err) {
    console.error('[Alerts] Could not look for notices left behind:', err);
  }
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

/** The incident was opened or closed after the notice was saved, and a crash came before the notice knew it. */
async function withIncident(rule: NoticeRule, notices: AlertNotice[]): Promise<AlertNotice[]> {
  if (notices.every((notice) => notice.incident_id !== null)) return notices;
  const incident = await db
    .selectFrom('incidents')
    .select(['id', 'status', 'resolved_at'])
    .where('organization_id', '=', rule.organization_id)
    .where('source', '=', 'alert')
    .where('alert_rule_id', '=', rule.id)
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!incident) return notices;
  return notices.map((notice) => {
    const since = Date.parse(notice.kind === 'resolved' ? notice.resolved_at : notice.firing_since);
    const active = incident.status === 'open' || incident.status === 'investigating';
    const same = active || (incident.resolved_at !== null && new Date(incident.resolved_at).getTime() >= since);
    return notice.incident_id === null && same ? { ...notice, incident_id: incident.id } : notice;
  });
}

export const databaseNotices: NoticeStore = {
  async whileLive(rule, offer) {
    const offered = await whileRuleEnabled(rule, async (trx) => {
      if (rule.alert_type === 'span' && !(await lockLiveProject(trx, rule))) return null;
      return { result: await offer(true) };
    });
    return offered ? offered.result : offer(false);
  },

  async claim(rule, mine, mayFire) {
    if (!mayFire) await dropFiringNotices(db, rule);
    const { taken, missing } = await db.transaction().execute(async (trx) => {
      const rows = await trx
        .selectFrom('alert_pending_notices')
        .select(['id', 'job_key as key', 'notice', sql<boolean>`offer_after > now()`.as('leased')])
        .where('organization_id', '=', rule.organization_id)
        .where('rule_id', '=', rule.id)
        .orderBy('id')
        .forUpdate()
        .execute();
      const taken = offerable(rows, mine);
      if (taken.length > 0) {
        await trx
          .updateTable('alert_pending_notices')
          .set({ offer_after: sql<Date>`now() + make_interval(secs => ${LEASE_SECONDS})` })
          .where('organization_id', '=', rule.organization_id)
          .where('id', 'in', taken.map((row) => row.id))
          .execute();
      }
      // Behind one somebody else is offering: they go with the next pass, not when the lease is over.
      const blocked = rows.slice(taken.length).filter((row) => mine.includes(row.key));
      if (blocked.length > 0) {
        await trx
          .updateTable('alert_pending_notices')
          .set({ offer_after: sql<Date>`now()` })
          .where('organization_id', '=', rule.organization_id)
          .where('id', 'in', blocked.map((row) => row.id))
          .execute();
      }
      const saved = new Set(rows.map((row) => row.key));
      return { taken, missing: mine.filter((key) => !saved.has(key)) };
    });
    const left = taken.filter((row) => !mine.includes(row.key));
    if (left.length === 0) return { take: taken.map((row) => row.notice), missing };
    return { take: await withIncident(rule, taken.map((row) => row.notice)), missing };
  },

  async accepted(rule, key) {
    await db
      .deleteFrom('alert_pending_notices')
      .where('organization_id', '=', rule.organization_id)
      .where('job_key', '=', key)
      .execute();
  },

  async release(rule, keys) {
    await db
      .updateTable('alert_pending_notices')
      .set({ offer_after: sql<Date>`now()` })
      .where('organization_id', '=', rule.organization_id)
      .where('job_key', 'in', keys)
      .execute();
  },

  async leftBehind(span) {
    // tenant-scope-ok: system pass over every organization, each notice goes out for its own rule
    await sql`
      DELETE FROM alert_pending_notices n
      USING alert_rules r
      JOIN organizations o ON o.id = r.organization_id
      LEFT JOIN projects p ON p.id = r.project_id
      WHERE r.id = n.rule_id AND n.offer_after <= now()
        AND (o.deleted_at IS NOT NULL OR p.deleted_at IS NOT NULL)
    `.execute(db);
    // Organizations take turns; in each the one that waits longest since its last offer is first.
    const { rows } = await sql<NoticeRule>`
      SELECT id, organization_id, project_id, alert_type FROM (
        SELECT r.id, r.organization_id, r.project_id, r.alert_type, min(n.offer_after) AS since,
               row_number() OVER (PARTITION BY r.organization_id ORDER BY min(n.offer_after), r.id) AS turn
        FROM alert_pending_notices n
        JOIN alert_rules r ON r.id = n.rule_id AND r.organization_id = n.organization_id
        WHERE n.offer_after <= now() AND (r.alert_type = 'span') = ${span}
        GROUP BY r.id
      ) waiting
      ORDER BY turn, since, id
      LIMIT ${LEFTOVER_RULES}
    `.execute(db);
    return rows;
  },
};
