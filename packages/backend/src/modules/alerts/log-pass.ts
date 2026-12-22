import type { Selectable } from 'kysely';
import { config } from '../../config/index.js';
import { db, pool } from '../../database/connection.js';
import type { AlertRulesTable } from '../../database/types.js';
import { Slots } from '../../utils/slots.js';
import { hookAllowsEvaluation } from './evaluation-hook.js';
import { usesInstances } from './metric-evaluator.js';
import { ProcessLock } from './process-lock.js';
import {
  claimChecksMessages,
  hasFailure,
  hasOpenChecks,
  lastAttempt,
  pauseIsOver,
  QUERY_FAILURE_TEXTS,
  recordRuleFailure,
  recordRuleSuccess,
} from './rule-health.js';
import { deliverInTime, mayStartInPass, type DeliverAlertResults } from './span-pass.js';
import type { AlertEvaluationResult } from './types.js';

/**
 * The evaluation pass of log and metric alert rules, once a minute.
 *
 * - Every organization has a lane of its own: its rules run one after the other, and a
 *   lane still going at the next minute is left alone while the others start again. A
 *   slow query therefore delays the rules of its own organization only.
 * - A few rules run at a time over all lanes, bounded by the database pool and in turn.
 *   Rules that timed out last time share half of the places, so that they never hold
 *   all of them.
 * - A lane starts no rule after 50 s (25 s for one that timed out last time). Rules
 *   left over come first at the next pass.
 * - One worker process evaluates at a time, and one evaluation of a rule at a time in it.
 * - Failures are recorded on the rule and told to people, see rule-health.ts.
 */

type Rule = Selectable<AlertRulesTable>;

/** Evaluates one rule; `projectIds` are the projects of its organization, for organization-wide log rules. */
export type EvaluateLogRule = (rule: Rule, projectIds: string[], now: Date) => Promise<AlertEvaluationResult[]>;

const lock = new ProcessLock('log-alert-pass');
/** Organizations whose lane is going in this process. */
const lanes = new Set<string>();

/**
 * Rules evaluated at once. One holds up to two connections, so the setting is cut to a
 * quarter of the pool. At least two, or one slow rule would hold up everybody.
 */
export function logAlertConcurrency(setting: number, poolSize: number): number {
  return Math.max(2, Math.min(setting, Math.floor(poolSize / 4)));
}

const concurrency = logAlertConcurrency(config.LOG_ALERT_CONCURRENCY, pool.options?.max ?? 10);
const places = new Slots(concurrency);
const slowPlaces = new Slots(Math.floor(concurrency / 2));

export async function runLogAlertPass(options: {
  now?: Date;
  deliver?: DeliverAlertResults;
  evaluate: EvaluateLogRule;
}): Promise<AlertEvaluationResult[]> {
  const results = await lock.run(async () => {
    const rules = await db
      .selectFrom('alert_rules')
      .selectAll()
      .where('enabled', '=', true)
      // tenant-scope-ok: system pass over every organization, each rule is evaluated in its own.
      // Span rules have their own pass (span-pass.ts).
      .where('alert_type', '!=', 'span')
      .orderBy('id')
      .execute();

    const byOrganization = new Map<string, Rule[]>();
    for (const rule of rules) {
      if (lanes.has(rule.organization_id)) continue;
      const own = byOrganization.get(rule.organization_id);
      if (own) own.push(rule);
      else byOrganization.set(rule.organization_id, [rule]);
    }
    const organizations = [...byOrganization.keys()];
    for (const id of organizations) lanes.add(id);
    try {
      const projects = await projectsOfOrgWideRules([...byOrganization.values()].flat());
      const done = await Promise.all(
        organizations.map((id) =>
          runLane(id, byOrganization.get(id)!, projects.get(id) ?? [], options)
            .catch((err): AlertEvaluationResult[] => {
              console.error(`[Alerts] The alert rules of organization ${id} were not all evaluated:`, err);
              return [];
            })
            .finally(() => lanes.delete(id))
        )
      );
      return done.flat();
    } finally {
      for (const id of organizations) lanes.delete(id);
    }
  });
  return results ?? [];
}

/** The projects of every organization with an organization-wide log rule, in one query. */
async function projectsOfOrgWideRules(rules: Rule[]): Promise<Map<string, string[]>> {
  const projects = new Map<string, string[]>();
  const ids = [...new Set(rules.filter((r) => !r.project_id && !usesInstances(r.alert_type)).map((r) => r.organization_id))];
  if (ids.length === 0) return projects;
  const rows = await db.selectFrom('projects').select(['id', 'organization_id']).where('organization_id', 'in', ids).execute();
  for (const id of ids) projects.set(id, []);
  for (const row of rows) projects.get(row.organization_id)?.push(row.id);
  return projects;
}

async function runLane(
  organizationId: string,
  rules: Rule[],
  projectIds: string[],
  options: { now?: Date; deliver?: DeliverAlertResults; evaluate: EvaluateLogRule }
): Promise<AlertEvaluationResult[]> {
  const { deliver, evaluate } = options;
  const clock = () => options.now ?? new Date();
  const startedAt = Date.now();
  const results: AlertEvaluationResult[] = [];
  const evaluated: Array<{ rule: Rule; at: Date }> = [];
  let mayTell = rules.some(hasOpenChecks);

  const handOver = async (rule: Pick<Rule, 'id'>, found: AlertEvaluationResult[]) => {
    results.push(...found);
    if (!deliver || found.length === 0) return;
    try {
      await deliverInTime(rule, found, deliver);
    } catch (err) {
      console.error(`[Alerts] Failed to hand over the notifications of rule ${rule.id}:`, err);
    }
  };

  const slow = (rule: Rule) => rule.consecutive_timeouts > 0;
  const due = rules
    .filter((rule) => pauseIsOver(rule, clock()))
    .sort((a, b) => Number(slow(a)) - Number(slow(b)) || lastAttempt(a) - lastAttempt(b));

  for (const listed of due) {
    if (!mayStartInPass(listed, Date.now() - startedAt)) continue;
    if (!(await hookAllowsEvaluation(listed))) continue;

    const attempt = async (): Promise<AlertEvaluationResult[]> => {
      const now = clock();
      // The list can be a minute old: decide on the rule as it is now.
      const rule = await db
        .selectFrom('alert_rules')
        .selectAll()
        .where('id', '=', listed.id)
        .where('organization_id', '=', organizationId)
        .where('enabled', '=', true)
        .executeTakeFirst();
      if (!rule || !pauseIsOver(rule, now)) return [];
      let found: AlertEvaluationResult[];
      try {
        found = await evaluate(rule, projectIds, now);
      } catch (err) {
        console.error(`[Alerts] Rule ${rule.id} skipped, evaluation failed:`, err);
        await recordRuleFailure(rule, err, now, QUERY_FAILURE_TEXTS);
        mayTell = true;
        return [];
      }
      if (hasFailure(rule)) await recordRuleSuccess(rule, now);
      else evaluated.push({ rule, at: now });
      return found;
    };

    try {
      await handOver(
        listed,
        await (slow(listed) ? slowPlaces.run(() => places.run(attempt)) : places.run(attempt))
      );
    } catch (err) {
      console.error(`[Alerts] Rule ${listed.id} skipped:`, err);
    }
  }

  await markEvaluated(organizationId, evaluated);
  if (mayTell) {
    for (const message of await claimChecksMessages(organizationId, clock())) await handOver({ id: message.rule_id }, [message]);
  }
  return results;
}

/**
 * `last_evaluated_at` of the rules evaluated in a lane, in batches. A failure is logged
 * and never drops notifications (their transitions are already committed).
 */
async function markEvaluated(organizationId: string, evaluated: Array<{ rule: Rule; at: Date }>): Promise<void> {
  const BATCH = 1000;
  for (let i = 0; i < evaluated.length; i += BATCH) {
    const batch = evaluated.slice(i, i + BATCH);
    try {
      await db
        .updateTable('alert_rules')
        .set({ last_evaluated_at: batch[batch.length - 1].at })
        .where('organization_id', '=', organizationId)
        .where('id', 'in', batch.map(({ rule }) => rule.id))
        .execute();
    } catch (err) {
      console.error('[Alerts] Failed to record last_evaluated_at:', err);
    }
  }
}
