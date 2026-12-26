/**
 * The state of a Sigma rule: draft and off do not run, test runs and records
 * its detections apart, production also opens incidents and notifies. Every
 * change of state made by people goes through setRuleState, which holds the
 * plan limit, refuses rules the engine cannot run and makes the linked alert
 * rule follow. `sigma_rules.enabled` is kept in step by the database: true only
 * in production.
 */

import { sql, type Transaction } from 'kysely';
import type { SigmaRuleState } from '@logtide/shared';
import { context } from '@logtide/shared/context';
import { db } from '../../database/connection.js';
import { assertWithinLimit, withLimitLock } from '../../capabilities/index.js';
import type { Database } from '../../database/types.js';
import { alertsService, type StoppedAlertRule } from '../alerts/service.js';
import type { SupportResult } from '@logtide/sigma-engine/internals';
import { canRun, storedRuleSupport } from './support-state.js';
import { isRunning, RUNNING_STATES } from './types.js';

/** The state `enabled` asks for when a client writes it. */
export function stateForEnabled(enabled: boolean): SigmaRuleState {
  return enabled ? 'production' : 'off';
}

export interface RuleActor {
  organizationId: string;
  /** Null for a credential without a user. */
  userId: string | null;
}

export interface StateOptions {
  /** A rule in this state when it is written stays as it is. */
  unless?: SigmaRuleState;
  /** Nobody asked for this state of these rules: a synchronization did. */
  automatic?: boolean;
}

export interface RuleStateChange {
  id: string;
  title: string;
  from: SigmaRuleState;
  to: SigmaRuleState;
}

export interface SetRuleStateResult {
  /** Rules of the organization among the ids given. */
  found: string[];
  changed: RuleStateChange[];
  /** Rules the engine cannot run, left as they were. */
  unsupported: { id: string; problems: SupportResult['problems'] }[];
}

/** Rules that run, the input of the sigma.max_active_rules limit. */
export async function countRunningRules(organizationId: string): Promise<number> {
  const row = await db
    .selectFrom('sigma_rules')
    .select((eb) => eb.fn.countAll().as('count'))
    .where('organization_id', '=', organizationId)
    .where('state', 'in', RUNNING_STATES)
    .executeTakeFirst();
  return Number(row?.count ?? 0);
}

/**
 * Throws CapabilityError when `adding` more rules cannot run. Call it inside
 * withLimitLock(organizationId, 'sigma.max_active_rules').
 */
export async function assertRoomForRules(organizationId: string, adding: number): Promise<void> {
  if (adding <= 0) return;
  await context.runAsSystem('sigma:active-rules-limit-check', async () => {
    await context.with({ organizationId }, async () => {
      await assertWithinLimit('sigma.max_active_rules', await countRunningRules(organizationId), adding);
    });
  });
}

/**
 * Move rules to a state. Ids of other organizations are ignored. All or
 * nothing against the plan limit: CapabilityError propagates and nothing has
 * changed.
 */
export async function setRuleState(
  ids: string[],
  state: SigmaRuleState,
  actor: RuleActor,
  options: StateOptions = {}
): Promise<SetRuleStateResult> {
  if (ids.length === 0) return { found: [], changed: [], unsupported: [] };
  if (!isRunning(state)) return change([...new Set(ids)], state, actor, options);
  return withLimitLock(actor.organizationId, 'sigma.max_active_rules', () => change([...new Set(ids)], state, actor, options));
}

async function change(
  ids: string[], state: SigmaRuleState, actor: RuleActor, options: StateOptions
): Promise<SetRuleStateResult> {
  const { organizationId } = actor;
  const rows = await db
    .selectFrom('sigma_rules')
    .select([
      'id', 'state', 'sigma_id', 'sigmahq_path', 'logsource', 'detection', 'raw_yaml', 'conversion_status',
      'support_version', 'support_problems',
    ])
    .where('organization_id', '=', organizationId)
    .where('id', '=', sql<string>`ANY(${ids}::uuid[])`)
    .execute();

  const unsupported: SetRuleStateResult['unsupported'] = [];
  // A rule already in the state is looked at too: its linked alert may not be.
  const allowed = rows.filter((row) => {
    if (!isRunning(state) || row.state === state) return true;
    const support = storedRuleSupport(row);
    const runs = canRun(support);
    if (!runs) unsupported.push({ id: row.id, problems: support.problems });
    return runs;
  });
  const found = rows.map((r) => r.id);
  if (allowed.length === 0) return { found, changed: [], unsupported };
  if (isRunning(state)) {
    await assertRoomForRules(organizationId, allowed.filter((r) => !isRunning(r.state)).length);
  }

  const { changed, stopped } = await db
    .transaction()
    .execute((trx) => writeState(trx, allowed.map((r) => r.id), state, actor, options));
  await closeStoppedAlerts(stopped);
  return { found, changed, unsupported };
}

/** The rules and their linked alerts, in one transaction. What `stopped` holds is for closeStoppedAlerts, once it is saved. */
async function writeState(
  trx: Transaction<Database>, ids: string[], state: SigmaRuleState, { organizationId, userId }: RuleActor, { unless, automatic }: StateOptions
): Promise<{ changed: RuleStateChange[]; stopped: StoppedAlertRule[] }> {
  const locked = await trx
    .selectFrom('sigma_rules')
    .select(['id', 'title', 'state', 'alert_rule_id', 'linked_alert_paused'])
    .where('organization_id', '=', organizationId)
    .where('id', '=', sql<string>`ANY(${ids}::uuid[])`)
    // Not those already in the state: their linked alert may have to be put right.
    .$if(unless !== undefined, (qb) => qb.where('state', '!=', unless!))
    .orderBy('id')
    .forUpdate()
    .execute();
  const moving = locked.filter((r) => r.state !== state);
  if (moving.length > 0) {
    await trx
      .updateTable('sigma_rules')
      .set({
        state,
        state_changed_at: new Date(),
        state_changed_by: userId,
        state_before_pack_off: null,
        updated_at: new Date(),
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', sql<string>`ANY(${moving.map((r) => r.id)}::uuid[])`)
      .execute();
  }
  return {
    changed: moving.map((r) => ({ id: r.id, title: r.title, from: r.state, to: state })),
    stopped: await followState(trx, locked, state, organizationId, state === 'off' && !automatic),
  };
}

/**
 * Switches off a rule in the transaction that writes the text the engine cannot
 * run: there is never a rule in production that does not run. The caller gives
 * the answer to closeStoppedAlerts once the transaction is saved.
 */
export async function switchOffWithin(trx: Transaction<Database>, ruleId: string, actor: RuleActor): Promise<StoppedAlertRule[]> {
  return (await writeState(trx, [ruleId], 'off', actor, { automatic: true })).stopped;
}

/** Closes the incidents of alerts that were firing, when everything else is saved: one that fails stops no other. */
export async function closeStoppedAlerts(stopped: StoppedAlertRule[]): Promise<void> {
  for (const alert of stopped) {
    try {
      await alertsService.closeStopped(alert);
    } catch (error) {
      console.error(`[Sigma] Could not close the incident of alert rule ${alert.previous.id}:`, error);
    }
  }
}

/**
 * The linked alert rules, in the transaction of the state: paused when they are
 * active and the rule leaves production, resumed only if this is what paused
 * them. A rule already in its state is put right too, so asking again repairs.
 * An alert that was active beside a rule that was off at the upgrade is left
 * alone until somebody asks for off (`always`).
 */
async function followState(
  trx: Transaction<Database>,
  rules: { id: string; state: SigmaRuleState; alert_rule_id: string | null; linked_alert_paused: boolean }[],
  state: SigmaRuleState,
  organizationId: string,
  always: boolean
): Promise<StoppedAlertRule[]> {
  const linked = rules.filter((r) => r.alert_rule_id && (always || r.linked_alert_paused || r.state === 'production'));
  if (linked.length === 0) return [];
  const alerts = await trx
    .selectFrom('alert_rules')
    .select(['id', 'enabled'])
    .where('organization_id', '=', organizationId)
    .where('id', 'in', linked.map((r) => r.alert_rule_id!))
    .orderBy('id')
    .forUpdate()
    .execute();

  const stopped: StoppedAlertRule[] = [];
  for (const { id: alertId, enabled } of alerts) {
    for (const rule of linked.filter((r) => r.alert_rule_id === alertId)) {
      const pause = state !== 'production' && enabled;
      const resume = state === 'production' && rule.linked_alert_paused;
      if (!pause && !resume) continue;
      const before = await alertsService.switchWithin(trx, alertId, organizationId, resume);
      if (before) stopped.push(before);
      await trx
        .updateTable('sigma_rules')
        .set({ linked_alert_paused: pause })
        .where('organization_id', '=', organizationId)
        .where('id', '=', rule.id)
        .execute();
    }
  }
  return stopped;
}

/** Audit action of a change of state: what matters is whether the rule notifies. */
export function auditActionFor(from: SigmaRuleState | null, to: SigmaRuleState) {
  if (to === 'production') return 'rule.enabled' as const;
  if (to === 'off' || from === 'production') return 'rule.disabled' as const;
  return 'rule.updated' as const;
}
