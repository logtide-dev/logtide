/**
 * The state of a Sigma rule: draft and off do not run, test runs and records
 * its detections apart, production also opens incidents and notifies. Every
 * change of state made by people goes through setRuleState, which holds the
 * plan limit, refuses rules the engine cannot run and makes the linked alert
 * rule follow. `sigma_rules.enabled` is kept in step by the database: true only
 * in production.
 */

import { sql } from 'kysely';
import type { SigmaRuleState } from '@logtide/shared';
import { context } from '@logtide/shared/context';
import { db } from '../../database/connection.js';
import { assertWithinLimit, withLimitLock } from '../../capabilities/index.js';
import { alertsService } from '../alerts/service.js';
import type { SupportResult } from './support-check.js';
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
 * changed. A rule that is `unless` when it is written stays as it is.
 */
export async function setRuleState(
  ids: string[],
  state: SigmaRuleState,
  actor: RuleActor,
  unless?: SigmaRuleState
): Promise<SetRuleStateResult> {
  if (ids.length === 0) return { found: [], changed: [], unsupported: [] };
  if (!isRunning(state)) return change([...new Set(ids)], state, actor, unless);
  return withLimitLock(actor.organizationId, 'sigma.max_active_rules', () => change([...new Set(ids)], state, actor, unless));
}

async function change(
  ids: string[], state: SigmaRuleState, actor: RuleActor, unless?: SigmaRuleState
): Promise<SetRuleStateResult> {
  const { organizationId, userId } = actor;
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
  const movable = rows.filter((row) => {
    if (!isRunning(state) || row.state === state) return row.state !== state;
    const support = storedRuleSupport(row);
    const runs = canRun(support);
    if (!runs) unsupported.push({ id: row.id, problems: support.problems });
    return runs;
  });
  const found = rows.map((r) => r.id);
  if (movable.length === 0) return { found, changed: [], unsupported };
  if (isRunning(state)) {
    await assertRoomForRules(organizationId, movable.filter((r) => !isRunning(r.state)).length);
  }

  const { changed, pause, resume } = await db.transaction().execute(async (trx) => {
    const locked = await trx
      .selectFrom('sigma_rules')
      .select(['id', 'title', 'state', 'alert_rule_id', 'linked_alert_paused'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', sql<string>`ANY(${movable.map((r) => r.id)}::uuid[])`)
      .where('state', 'not in', unless ? [state, unless] : [state])
      .orderBy('id')
      .forUpdate()
      .execute();
    if (locked.length === 0) return { changed: [], pause: [], resume: [] };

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
      .where('id', '=', sql<string>`ANY(${locked.map((r) => r.id)}::uuid[])`)
      .execute();

    // The linked alert rule: paused when it was active and the rule leaves
    // production, resumed only if this is what paused it.
    const leaving = locked.filter((r) => r.state === 'production' && r.alert_rule_id).map((r) => r.alert_rule_id!);
    const pause = leaving.length === 0 ? [] : (
      await trx
        .selectFrom('alert_rules')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('id', 'in', leaving)
        .where('enabled', '=', true)
        .execute()
    ).map((r) => r.id);
    if (pause.length > 0) {
      await trx
        .updateTable('sigma_rules')
        .set({ linked_alert_paused: true })
        .where('organization_id', '=', organizationId)
        .where('alert_rule_id', 'in', pause)
        .where('id', '=', sql<string>`ANY(${locked.map((r) => r.id)}::uuid[])`)
        .execute();
    }
    const resume = state !== 'production' ? [] : locked.filter((r) => r.linked_alert_paused && r.alert_rule_id);
    if (resume.length > 0) {
      await trx
        .updateTable('sigma_rules')
        .set({ linked_alert_paused: false })
        .where('organization_id', '=', organizationId)
        .where('id', 'in', resume.map((r) => r.id))
        .execute();
    }
    return {
      changed: locked.map((r) => ({ id: r.id, title: r.title, from: r.state, to: state })),
      pause,
      resume: resume.map((r) => r.alert_rule_id!),
    };
  });

  // Through the alerts service: pausing a firing alert also closes its incident.
  for (const id of pause) await alertsService.updateAlertRule(id, organizationId, { enabled: false });
  for (const id of resume) await alertsService.updateAlertRule(id, organizationId, { enabled: true });
  return { found, changed, unsupported };
}

/** Audit action of a change of state: what matters is whether the rule notifies. */
export function auditActionFor(from: SigmaRuleState | null, to: SigmaRuleState) {
  if (to === 'production') return 'rule.enabled' as const;
  if (to === 'off' || from === 'production') return 'rule.disabled' as const;
  return 'rule.updated' as const;
}
