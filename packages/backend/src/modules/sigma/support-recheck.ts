/**
 * Runs the support check on the stored rules that have not had it: after the
 * upgrade, and again whenever SUPPORT_VERSION is raised. It works in small
 * batches, one transaction each, so it can stop anywhere and go on later, and
 * several workers can run it at once.
 *
 * Running rules that are not supported are switched off; running rules whose
 * result may change are kept quiet for 24 hours. The owners and admins of the
 * organization get one notification listing both.
 */

import { sql } from 'kysely';
import { db } from '../../database/connection.js';
import { SUPPORT_VERSION } from './support-check.js';
import { recordVersion } from './rule-versions.js';
import { supportColumns, unsupportedNotes } from './support-state.js';
import { isRunning } from './types.js';
import { planRuleUpgrade, UPGRADE_QUIET_MS, type RuleUpgradePlan, type StoredRuleRow } from './rule-upgrade.js';
import { DETECTION_PACKS } from '../detection-packs/pack-definitions.js';

export const RECHECK_BATCH_SIZE = 100;
/** Rule titles listed in the notification before "and N more". */
const NOTICE_TITLES = 10;

/**
 * Pack rules that match common words went from high to medium in 1.10. Rules
 * created by an earlier activation follow, unless someone changed them.
 */
const LOWERED_PACK_RULES = ['brute-force-detection', 'privilege-escalation', 'session-hijacking'];

function loweredLevel(sigmaId: string | null): string | null {
  const pack = DETECTION_PACKS.find((p) => p.id === 'auth-security')!;
  const rule = pack.rules.find((r) => sigmaId === `pack-${pack.id}-${r.id}`);
  return rule && LOWERED_PACK_RULES.includes(rule.id) ? rule.level : null;
}

/** A row the check itself chokes on must not block the batch for ever. */
function planOrRefuse(row: StoredRuleRow): RuleUpgradePlan {
  try {
    return planRuleUpgrade(row);
  } catch (error) {
    console.error('[SigmaSupport] Could not check rule %s:', row.id, error);
    return {
      detection: row.detection as Record<string, any>,
      rawYaml: null,
      support: {
        supported: false,
        problems: [{ code: 'invalid_selection', message: 'The rule could not be read', path: 'detection' }],
      },
      changes: [],
      quiet: false,
    };
  }
}

/** Rows that still need the check, of organizations that are not deleted. */
function staleRules() {
  // tenant-scope-ok: the caller adds the organization
  return db
    .selectFrom('sigma_rules')
    .where((eb) => eb.or([eb('support_version', 'is', null), eb('support_version', '<', SUPPORT_VERSION)]));
}

/** Check one batch. Returns how many rules it looked at. */
export async function recheckRuleBatch(limit: number = RECHECK_BATCH_SIZE, now: Date = new Date()): Promise<number> {
  return db.transaction().execute(async (trx) => {
    const rows = await trx
      .selectFrom('sigma_rules')
      .selectAll()
      .where((eb) => eb.or([eb('support_version', 'is', null), eb('support_version', '<', SUPPORT_VERSION)]))
      // Every organization on purpose: this is the instance's own upgrade pass.
      .where('organization_id', 'is not', null)
      .orderBy('id')
      .limit(limit)
      .forUpdate()
      .skipLocked()
      .execute();

    for (const row of rows) {
      const plan = planOrRefuse(row);
      const disable = isRunning(row.state) && !plan.support.supported;
      const quiet = isRunning(row.state) && plan.support.supported && plan.quiet;

      let level: string | null = null;
      const lowered = loweredLevel(row.sigma_id);
      if (lowered && row.level === 'high' && !row.raw_yaml) {
        const activation = await trx
          .selectFrom('detection_pack_activations')
          .select('custom_thresholds')
          .where('organization_id', '=', row.organization_id)
          .where('pack_id', '=', 'auth-security')
          .executeTakeFirst();
        const chosen = (activation?.custom_thresholds as Record<string, { level?: string }> | null) ?? {};
        if (!Object.entries(chosen).some(([id, o]) => row.sigma_id?.endsWith(id) && o.level)) level = lowered;
      }

      await trx
        .updateTable('sigma_rules')
        .set({
          ...supportColumns(plan.support),
          ...(plan.support.supported ? {} : { conversion_notes: unsupportedNotes(plan.support) }),
          detection: JSON.parse(JSON.stringify(plan.detection)),
          ...(plan.rawYaml ? { raw_yaml: plan.rawYaml } : {}),
          ...(level ? { level } : {}),
          ...(disable ? { state: 'off' as const, state_changed_at: now, support_notice: 'disabled' as const } : {}),
          ...(quiet
            ? { quiet_until: new Date(now.getTime() + UPGRADE_QUIET_MS), support_notice: 'quiet' as const }
            : {}),
        })
        .where('organization_id', '=', row.organization_id)
        .where('id', '=', row.id)
        .execute();
      // The rule now says what it did under the old engine: keep what people wrote.
      if (plan.rawYaml && row.raw_yaml) {
        await recordVersion(trx, {
          organizationId: row.organization_id,
          ruleId: row.id,
          yaml: plan.rawYaml,
          origin: 'upgrade',
          userId: null,
          previous: { yaml: row.raw_yaml, updatedAt: row.updated_at },
        });
      }
    }
    return rows.length;
  });
}

/**
 * Tell the admins of every organization whose rules are all checked what
 * changed. The flags are cleared in the same transaction as the notification is
 * written, so it is sent exactly once.
 */
export async function sendSupportNotices(): Promise<number> {
  const pending = await db
    .selectFrom('sigma_rules')
    .innerJoin('organizations', 'organizations.id', 'sigma_rules.organization_id')
    .select('sigma_rules.organization_id')
    .distinct()
    .where('sigma_rules.support_notice', 'is not', null)
    .where('organizations.deleted_at', 'is', null)
    .execute();

  let sent = 0;
  for (const { organization_id: organizationId } of pending) {
    const unchecked = await staleRules()
      .select('id')
      .where('organization_id', '=', organizationId)
      .limit(1)
      .executeTakeFirst();
    if (unchecked) continue;

    const notified = await db.transaction().execute(async (trx) => {
      const rules = await trx
        .selectFrom('sigma_rules')
        .select(['id', 'title', 'support_notice'])
        .where('organization_id', '=', organizationId)
        .where('support_notice', 'is not', null)
        .orderBy('title')
        .forUpdate()
        .execute();
      if (rules.length === 0) return false;

      const admins = await trx
        .selectFrom('organization_members')
        .select('user_id')
        .where('organization_id', '=', organizationId)
        .where('role', 'in', ['owner', 'admin'])
        .execute();

      const list = (kind: 'disabled' | 'quiet') => rules.filter((r) => r.support_notice === kind);
      const names = (items: typeof rules) =>
        items.slice(0, NOTICE_TITLES).map((r) => r.title).join(', ') +
        (items.length > NOTICE_TITLES ? ` and ${items.length - NOTICE_TITLES} more` : '');
      const disabled = list('disabled');
      const quiet = list('quiet');
      const message = [
        disabled.length > 0
          ? `Turned off because the engine cannot evaluate them (${disabled.length}): ${names(disabled)}. Each rule shows the reason.`
          : null,
        quiet.length > 0
          ? `Their results may change, so for 24 hours they record detections without opening incidents or sending alerts (${quiet.length}): ${names(quiet)}.`
          : null,
      ]
        .filter(Boolean)
        .join(' ');

      if (admins.length > 0) {
        await trx
          .insertInto('notifications')
          .values(
            admins.map((a) => ({
              user_id: a.user_id,
              type: 'system' as const,
              title: 'Detection rules changed',
              message,
              organization_id: organizationId,
              project_id: null,
              metadata: {
                kind: 'sigma_support',
                disabled: disabled.map((r) => r.id),
                quiet: quiet.map((r) => r.id),
              },
            }))
          )
          .execute();
      }

      await trx
        .updateTable('sigma_rules')
        .set({ support_notice: null })
        .where('organization_id', '=', organizationId)
        .where('id', '=', sql<string>`ANY(${rules.map((r) => r.id)}::uuid[])`)
        .execute();
      return true;
    });
    if (notified) sent++;
  }
  return sent;
}

/** Check everything that needs it, a batch at a time, then send the notices. */
export async function runSupportRecheck(
  options: { batchSize?: number; pauseMs?: number; shouldStop?: () => boolean } = {}
): Promise<{ checked: number; notices: number }> {
  const { batchSize = RECHECK_BATCH_SIZE, pauseMs = 200, shouldStop = () => false } = options;
  let checked = 0;
  for (;;) {
    if (shouldStop()) return { checked, notices: 0 };
    const n = await recheckRuleBatch(batchSize);
    checked += n;
    if (n < batchSize) break;
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  return { checked, notices: await sendSupportNotices() };
}
