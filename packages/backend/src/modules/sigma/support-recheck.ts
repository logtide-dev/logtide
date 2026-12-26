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
import { SUPPORT_VERSION } from '@logtide/sigma-engine/internals';
import { recordVersion } from './rule-versions.js';
import { canRun, supportColumns, unsupportedNotes } from './support-state.js';
import { isRunning } from './types.js';
import { mayAlertLess, planRuleUpgrade, UPGRADE_QUIET_MS, type RuleUpgradePlan, type StoredRuleRow } from './rule-upgrade.js';
import { DETECTION_PACKS } from '../detection-packs/pack-definitions.js';
import { config, isSmtpConfigured } from '../../config/index.js';
import { createQueue } from '../../queue/connection.js';
import { SIGMA_NOTICE_QUEUE, type SigmaNoticeEmailData } from '../../queue/jobs/sigma-notice-email.js';
import { isReservedPackSigmaId } from './pack-ids.js';

export const RECHECK_BATCH_SIZE = 100;
/** Rule titles listed in the notification before "and N more". */
const NOTICE_TITLES = 10;
/** A rule that fired this recently is one somebody relies on: listed first. */
const RECENTLY_FIRED_MS = 30 * 24 * 60 * 60 * 1000;
const RULES_PATH = '/dashboard/security/rules';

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
      ignoresCount: false,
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

/**
 * Looks again at rules that are off because an earlier version refused them,
 * for reasons this one no longer has. Raising SUPPORT_VERSION instead would
 * look at every rule, and keep running ones quiet for no reason.
 */
async function reopenRefused(): Promise<void> {
  // tenant-scope-ok: the instance's own pass, over every organization
  await db
    .updateTable('sigma_rules')
    .set({ support_version: SUPPORT_VERSION - 1 })
    .where('support_version', '=', SUPPORT_VERSION)
    .where('state', '=', 'off')
    .where(
      sql<boolean>`jsonb_path_exists(support_problems, '$[*] ? (@.code == "unsafe_regex" || @.message like_regex "fieldref")')`
    )
    .execute();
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
      const running = isRunning(row.state);
      const disable = running && !canRun(plan.support);
      const quiet = running && canRun(plan.support) && plan.quiet;
      const counting = running && plan.ignoresCount;
      const less =
        running &&
        canRun(plan.support) &&
        row.support_version === null &&
        (row.conversion_status === 'success' || row.conversion_status === 'partial') &&
        isCustom(row) &&
        !!mayAlertLess(plan.detection);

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
          // Written only when rewritten: a stored value that is not a map
          // could not even be written back.
          ...(plan.detection !== row.detection ? { detection: JSON.parse(JSON.stringify(plan.detection)) } : {}),
          ...(plan.rawYaml ? { raw_yaml: plan.rawYaml } : {}),
          ...(level ? { level } : {}),
          ...(disable ? { state: 'off' as const, state_changed_at: now, support_notice: 'disabled' as const } : {}),
          ...(quiet
            ? { quiet_until: new Date(now.getTime() + UPGRADE_QUIET_MS), support_notice: 'quiet' as const }
            : {}),
          ...(less && !quiet && !counting ? { support_notice: 'alerts_less' as const } : {}),
          ...(counting ? { support_notice: 'ignores_count' as const } : {}),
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

type NoticeKind = 'disabled' | 'ignores_count' | 'quiet' | 'alerts_less';

export interface NoticeRule {
  id: string;
  title: string;
  support_notice: NoticeKind | null;
  last_fired_at: Date | string | null;
  /** The condition of a custom rule whose "not" filter may now exclude more. */
  lessCondition?: string | null;
}

const SECTIONS: Array<{ kind: NoticeKind; text: (count: number) => string }> = [
  {
    kind: 'disabled',
    text: (n) => `Turned off because the engine cannot evaluate them (${n}). Each rule shows the reason.`,
  },
  {
    kind: 'ignores_count',
    text: (n) =>
      `Still running, but they ignore their count or time window and fire on every matching log (${n}). Please decide whether to keep, change or turn off each one.`,
  },
  {
    kind: 'quiet',
    text: (n) =>
      `Their results may change, so for 24 hours they record detections without opening incidents or sending alerts (${n}).`,
  },
];

/** The text of the notice; rules that fired in the last 30 days come first. */
export function noticeMessage(rules: NoticeRule[], now: Date = new Date()): string {
  const recent = (r: NoticeRule) =>
    !!r.last_fired_at && now.getTime() - new Date(r.last_fired_at).getTime() < RECENTLY_FIRED_MS;

  return SECTIONS.flatMap(({ kind, text }) => {
    const found = rules.filter((r) => r.support_notice === kind);
    if (found.length === 0) return [];
    const ordered = [...found.filter(recent), ...found.filter((r) => !recent(r))];
    const fired = found.filter(recent).length;
    const names = ordered.slice(0, NOTICE_TITLES).map((r) => r.title).join(', ');
    const more = ordered.length > NOTICE_TITLES ? ` and ${ordered.length - NOTICE_TITLES} more` : '';
    const note = fired > 0 ? ` ${fired} of them fired in the last 30 days and are listed first.` : '';
    return [`${text(found.length)}${note} ${names}${more}.`];
  })
    .concat(lessSection(rules, recent))
    .join(' ');
}

/** Listed whatever else is said about the rule, as long as it still runs. */
function lessSection(rules: NoticeRule[], recent: (r: NoticeRule) => boolean): string[] {
  const found = rules.filter((r) => r.lessCondition && r.support_notice !== 'disabled');
  if (found.length === 0) return [];
  const ordered = [...found.filter(recent), ...found.filter((r) => !recent(r))];
  const names = ordered
    .slice(0, NOTICE_TITLES)
    .map((r) => `${r.title} (condition: ${r.lessCondition})`)
    .join(', ');
  const more = ordered.length > NOTICE_TITLES ? ` and ${ordered.length - NOTICE_TITLES} more` : '';
  return [
    `May alert less: a "not" filter now matches single elements of fields that hold lists, so some logs that used to alert are excluded (${found.length}). ${names}${more}.`,
  ];
}

const isCustom = (r: {
  sigmahq_path: string | null;
  repository_id: string | null;
  sigma_id: string | null;
  raw_yaml: string | null;
}) => !r.sigmahq_path && !r.repository_id && (!isReservedPackSigmaId(r.sigma_id) || !!r.raw_yaml);

/** Queue one email per admin. The job retries; a queue failure leaves the in-app notice. */
async function emailNotice(
  organizationId: string,
  userIds: string[],
  organization: string,
  message: string
): Promise<void> {
  if (!isSmtpConfigured()) return;
  const link = `${(config.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '')}${RULES_PATH}`;
  const queue = createQueue<SigmaNoticeEmailData>(SIGMA_NOTICE_QUEUE);
  for (const userId of userIds) {
    try {
      await queue.add('send', {
        organizationId,
        userId,
        subject: `LogTide: detection rules changed in ${organization}`,
        text: `${message}\n\nSee the rules: ${link}\n`,
      });
    } catch (error) {
      console.error('[SigmaSupport] Could not queue a notice email:', error);
    }
  }
}

/**
 * Tell the admins of every organization whose rules are all checked what
 * changed. The flags are cleared in the same transaction as the notification is
 * written, so it is written exactly once. The first notice of an organization
 * also goes by email.
 */
export async function sendSupportNotices(): Promise<number> {
  const pending = await db
    .selectFrom('sigma_rules')
    .innerJoin('organizations', 'organizations.id', 'sigma_rules.organization_id')
    .select(['sigma_rules.organization_id', 'organizations.name'])
    .distinct()
    .where('sigma_rules.support_notice', 'is not', null)
    .where('organizations.deleted_at', 'is', null)
    .execute();

  let sent = 0;
  for (const { organization_id: organizationId, name } of pending) {
    const unchecked = await staleRules()
      .select('id')
      .where('organization_id', '=', organizationId)
      .limit(1)
      .executeTakeFirst();
    if (unchecked) continue;

    const notice = await db.transaction().execute(async (trx) => {
      const rules = await trx
        .selectFrom('sigma_rules')
        .select(['id', 'title', 'support_notice', 'last_fired_at', 'detection', 'sigmahq_path', 'repository_id', 'sigma_id', 'raw_yaml'])
        .where('organization_id', '=', organizationId)
        .where('support_notice', 'is not', null)
        .orderBy('title')
        .forUpdate()
        .execute();
      if (rules.length === 0) return null;

      const admins = await trx
        .selectFrom('organization_members')
        .select('user_id')
        .where('organization_id', '=', organizationId)
        .where('role', 'in', ['owner', 'admin'])
        .execute();

      const emailedBefore = await trx
        .selectFrom('notifications')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where(sql<boolean>`metadata->>'kind' = 'sigma_support'`)
        .limit(1)
        .executeTakeFirst();

      const described: NoticeRule[] = rules.map((r) => ({
        ...r,
        lessCondition: isCustom(r) ? mayAlertLess(r.detection) : null,
      }));
      const message = noticeMessage(described);
      const ids = (kind: NoticeKind) => rules.filter((r) => r.support_notice === kind).map((r) => r.id);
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
                link: RULES_PATH,
                disabled: ids('disabled'),
                ignoresCount: ids('ignores_count'),
                quiet: ids('quiet'),
                mayAlertLess: described.filter((r) => r.lessCondition && r.support_notice !== 'disabled').map((r) => r.id),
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
      return { message, emailTo: emailedBefore ? [] : admins.map((a) => a.user_id) };
    });
    if (!notice) continue;
    sent++;
    await emailNotice(organizationId, notice.emailTo, name, notice.message);
  }
  return sent;
}

/** Check everything that needs it, a batch at a time, then send the notices. */
export async function runSupportRecheck(
  options: { batchSize?: number; pauseMs?: number; shouldStop?: () => boolean } = {}
): Promise<{ checked: number; notices: number }> {
  const { batchSize = RECHECK_BATCH_SIZE, pauseMs = 200, shouldStop = () => false } = options;
  let checked = 0;
  if (!shouldStop()) await reopenRefused();
  for (;;) {
    if (shouldStop()) return { checked, notices: 0 };
    const n = await recheckRuleBatch(batchSize);
    checked += n;
    if (n < batchSize) break;
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  return { checked, notices: await sendSupportNotices() };
}
