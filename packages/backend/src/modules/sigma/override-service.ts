/**
 * What an organization changed on a SigmaHQ or pack rule: severity, projects,
 * notes and recipients. Kept apart from the rule, so that a synchronization
 * never touches it, and applied wherever the rule is run or shown. Every query
 * carries the organization id.
 */

import crypto from 'crypto';
import { sql, type Transaction } from 'kysely';
import yaml from 'js-yaml';
import { loadYaml } from '../../utils/document-size.js';
import { loadedBytes, MAX_SOURCE_BYTES } from './rule-size.js';
import type { SigmaLevel, SigmaRuleOverride } from '@logtide/shared';
import { db } from '../../database/connection.js';
import type { Database } from '../../database/types.js';
import { notificationChannelsService } from '../notification-channels/service.js';
import { requestReadiness } from './logsource/readiness-queue.js';
import { assertRoomForRuleBytes } from './organization-size.js';
import { SigmaParser } from './parser.js';
import { keepAttribution } from './attribution.js';
import { classifySource, reconstructYaml } from './yaml.js';
import { recordVersion } from './rule-versions.js';
import { storedRuleSupport, supportColumns, unsupportedNotes } from './support-state.js';
import { checkRuleSupport } from './support-check.js';
import { ignoresCount, isStale, planRuleUpgrade } from './rule-upgrade.js';
import type { ParsedSigmaRule } from './types.js';

export class OverrideError extends Error {
  constructor(message: string, readonly statusCode: 400 | 404 | 409 = 400) {
    super(message);
    this.name = 'OverrideError';
  }
}

export interface OverrideInput {
  level?: SigmaLevel | null;
  projectIds?: string[] | null;
  notes?: string | null;
  emailRecipients?: string[] | null;
  channelIds?: string[] | null;
  /** Left out, it stays as it is: it has a field of its own on the page. */
  noticeCooldownSeconds?: number | null;
}

export type OverrideRow = {
  sigma_rule_id: string;
  level: SigmaLevel | null;
  source_level: string | null;
  project_ids: string[] | null;
  notes: string | null;
  email_recipients: string[] | null;
  channel_ids: string[] | null;
  notice_cooldown_seconds: number | null;
  updated_by: string | null;
  updated_at: Date | string;
};

/** How an override reads in the API; `ruleLevel` is the level of the source now. */
export function toOverride(row: OverrideRow, ruleLevel: string | null): SigmaRuleOverride {
  return {
    level: row.level,
    projectIds: row.project_ids,
    notes: row.notes,
    emailRecipients: row.email_recipients,
    channelIds: row.channel_ids,
    noticeCooldownSeconds: row.notice_cooldown_seconds,
    sourceLevel: (row.source_level as SigmaLevel | null) ?? null,
    sourceLevelChanged: row.level !== null && (row.source_level ?? null) !== (ruleLevel ?? null),
    updatedAt: new Date(row.updated_at).toISOString(),
    updatedBy: row.updated_by,
  };
}

export async function loadOverrides(organizationId: string, ruleIds?: string[]): Promise<Map<string, OverrideRow>> {
  if (ruleIds && ruleIds.length === 0) return new Map();
  let query = db.selectFrom('sigma_rule_overrides').selectAll().where('organization_id', '=', organizationId);
  if (ruleIds) query = query.where('sigma_rule_id', 'in', ruleIds);
  const rows = await query.execute();
  return new Map(rows.map((r) => [r.sigma_rule_id, r as OverrideRow]));
}

async function ownRule(ruleId: string, organizationId: string) {
  const rule = await db
    .selectFrom('sigma_rules')
    .selectAll()
    .where('id', '=', ruleId)
    .where('organization_id', '=', organizationId)
    .executeTakeFirst();
  if (!rule) throw new OverrideError('Sigma rule not found', 404);
  return rule;
}

/** Replace the override of a rule. Everything left empty keeps the source's value. */
export async function setOverride(
  ruleId: string,
  organizationId: string,
  input: OverrideInput,
  userId: string
): Promise<SigmaRuleOverride | null> {
  const rule = await ownRule(ruleId, organizationId);
  const custom = classifySource(rule) === 'custom';
  // Projects are all that is left of the tuning of a rule whose repository was removed.
  const projectsOnly = [input.level, input.notes, input.emailRecipients, input.channelIds].every((value) => value === undefined || value === null);
  if (custom && !(projectsOnly && (await loadOverrides(organizationId, [ruleId])).has(ruleId))) {
    throw new OverrideError('Only synchronized and pack rules are tuned this way: edit a custom rule directly', 409);
  }

  const projectIds = input.projectIds ? [...new Set(input.projectIds)] : null;
  if (projectIds) {
    if (projectIds.length === 0) throw new OverrideError('Choose at least one project, or disable the rule');
    const found = await db
      .selectFrom('projects')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .where('id', 'in', projectIds)
      .execute();
    if (found.length !== projectIds.length) throw new OverrideError('Project not found', 404);
  }
  if (custom && projectIds?.length === 1) {
    // A custom rule can say this by itself.
    await db
      .updateTable('sigma_rules')
      .set({ project_id: projectIds[0], updated_at: new Date() })
      .where('id', '=', ruleId)
      .where('organization_id', '=', organizationId)
      .execute();
    await resetOverride(ruleId, organizationId);
    return null;
  }
  const channelIds = input.channelIds ? [...new Set(input.channelIds)] : null;
  if (channelIds?.length && !(await notificationChannelsService.channelsBelongToOrg(channelIds, organizationId))) {
    throw new OverrideError('Notification destination not found', 404);
  }

  const cooldown =
    input.noticeCooldownSeconds !== undefined
      ? input.noticeCooldownSeconds
      : ((await loadOverrides(organizationId, [ruleId])).get(ruleId)?.notice_cooldown_seconds ?? null);

  const values = {
    level: input.level ?? null,
    source_level: input.level ? rule.level : null,
    project_ids: projectIds,
    notes: input.notes?.trim() ? input.notes.trim() : null,
    email_recipients: input.emailRecipients ?? null,
    channel_ids: channelIds,
    notice_cooldown_seconds: cooldown,
  };
  if (Object.values(values).every((v) => v === null)) {
    await resetOverride(ruleId, organizationId);
    return null;
  }

  const stored = { ...values, updated_by: userId, updated_at: new Date() };
  const row = await db
    .insertInto('sigma_rule_overrides')
    .values({ sigma_rule_id: ruleId, organization_id: organizationId, ...stored })
    .onConflict((oc) => oc.column('sigma_rule_id').doUpdateSet(stored).where('sigma_rule_overrides.organization_id', '=', organizationId))
    .returningAll()
    .executeTakeFirstOrThrow();
  await requestReadiness(organizationId);
  return toOverride(row as OverrideRow, rule.level);
}

/**
 * The channels of a synced rule, changed the way pages and clients did before
 * there were overrides: they go into the override, which is what is notified and
 * shown, and leave the rest of it alone. False for a custom rule, which has
 * channels of its own.
 */
export async function setOverrideChannels(
  ruleId: string,
  organizationId: string,
  channels: string[],
  userId: string
): Promise<boolean> {
  const rule = await ownRule(ruleId, organizationId);
  if (classifySource(rule) === 'custom') return false;
  const channelIds = [...new Set(channels)];
  if (channelIds.length > 0 && !(await notificationChannelsService.channelsBelongToOrg(channelIds, organizationId))) {
    throw new OverrideError('Notification destination not found', 404);
  }
  const stored = { channel_ids: channelIds, updated_by: userId, updated_at: new Date() };
  await db
    .insertInto('sigma_rule_overrides')
    .values({ sigma_rule_id: ruleId, organization_id: organizationId, ...stored })
    .onConflict((oc) => oc.column('sigma_rule_id').doUpdateSet(stored).where('sigma_rule_overrides.organization_id', '=', organizationId))
    .execute();
  return true;
}

/**
 * The minimum time between two notices of a rule, null for the default: on the
 * override of a synced or pack rule, which a synchronization never touches, and
 * on a custom rule itself. True when it went into an override.
 */
export async function setNoticeCooldown(
  ruleId: string,
  organizationId: string,
  seconds: number | null,
  userId: string
): Promise<boolean> {
  const rule = await ownRule(ruleId, organizationId);
  if (classifySource(rule) === 'custom') {
    await db.transaction().execute(async (trx) => {
      await trx
        .updateTable('sigma_rules')
        .set({ notice_cooldown_seconds: seconds })
        .where('id', '=', ruleId)
        .where('organization_id', '=', organizationId)
        .execute();
      // One kept from a removed repository can still have an override, for its projects: this value replaces the one there.
      await trx
        .updateTable('sigma_rule_overrides')
        .set({ notice_cooldown_seconds: null })
        .where('sigma_rule_id', '=', ruleId)
        .where('organization_id', '=', organizationId)
        .execute();
    });
    return false;
  }
  // updated_at stays: the page starts its tuning form again when it changes.
  const stored = { notice_cooldown_seconds: seconds, updated_by: userId };
  if (seconds !== null) {
    await db
      .insertInto('sigma_rule_overrides')
      .values({ sigma_rule_id: ruleId, organization_id: organizationId, ...stored })
      .onConflict((oc) => oc.column('sigma_rule_id').doUpdateSet(stored).where('sigma_rule_overrides.organization_id', '=', organizationId))
      .execute();
    return true;
  }
  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable('sigma_rule_overrides')
      .set(stored)
      .where('sigma_rule_id', '=', ruleId)
      .where('organization_id', '=', organizationId)
      .execute();
    // Nothing else tuned: the rule is as its source has it.
    await trx
      .deleteFrom('sigma_rule_overrides')
      .where('sigma_rule_id', '=', ruleId)
      .where('organization_id', '=', organizationId)
      .where((eb) =>
        eb.and((['level', 'project_ids', 'notes', 'email_recipients', 'channel_ids'] as const).map((c) => eb(c, 'is', null)))
      )
      .execute();
  });
  return true;
}

/** Back to the source's values. */
export async function resetOverride(ruleId: string, organizationId: string): Promise<boolean> {
  await ownRule(ruleId, organizationId);
  const result = await db
    .deleteFrom('sigma_rule_overrides')
    .where('sigma_rule_id', '=', ruleId)
    .where('organization_id', '=', organizationId)
    .executeTakeFirst();
  const removed = Number(result.numDeletedRows) > 0;
  if (removed) await requestReadiness(organizationId);
  return removed;
}

/**
 * Writes the tuning of rules into the rules themselves, for when they stop being
 * synchronized: a custom rule is edited directly, and tuning left behind would
 * go on winning over what people write. Projects stay in the override when they
 * are several, because a rule has one project or all of them, and all of them
 * would alert on logs nobody asked for. `nowhere`: rules tuned only to projects
 * that no longer exist, which ran nowhere and must not start to run everywhere.
 */
export async function writeOverridesIntoRules(
  trx: Transaction<Database>,
  organizationId: string,
  ruleIds: string[],
  userId: string | null
): Promise<{ nowhere: string[] }> {
  const nowhere: string[] = [];
  if (ruleIds.length === 0) return { nowhere };
  const projects = new Set(
    (
      await trx.selectFrom('projects').select('id').where('organization_id', '=', organizationId).where('deleted_at', 'is', null).execute()
    ).map((project) => project.id)
  );
  const rows = await trx
    .selectFrom('sigma_rule_overrides')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('sigma_rule_id', '=', sql<string>`ANY(${ruleIds}::uuid[])`)
    .execute();
  for (const override of rows as OverrideRow[]) {
    const rule = await trx
      .selectFrom('sigma_rules')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', override.sigma_rule_id)
      .executeTakeFirst();
    if (!rule) continue;
    const before = rule.raw_yaml ?? reconstructYaml(rule);
    let text = override.level && override.level !== rule.level ? withLevel(before, override.level) : before;
    if (override.notes) {
      const notes = override.notes.split(/\r?\n/).map((note) => `# ${note}`.trimEnd()).join('\n');
      text = `# Notes kept from when it was synchronized:\n${notes}\n${text}`;
    }
    const scope = override.project_ids?.filter((id) => projects.has(id)) ?? null;
    const several = (scope?.length ?? 0) > 1;
    if (scope?.length === 0) nowhere.push(rule.id);
    await trx
      .updateTable('sigma_rules')
      .set({
        level: override.level ?? rule.level,
        raw_yaml: text,
        ...(override.email_recipients ? { email_recipients: override.email_recipients } : {}),
        ...(override.notice_cooldown_seconds !== null ? { notice_cooldown_seconds: override.notice_cooldown_seconds } : {}),
        ...(scope?.length === 1 ? { project_id: scope[0] } : {}),
        updated_at: new Date(),
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', rule.id)
      .execute();
    if (text !== before) {
      await recordVersion(trx, {
        organizationId, ruleId: rule.id, yaml: text, origin: 'edited', userId, previous: { yaml: before, updatedAt: rule.updated_at },
      });
    }
    if (override.channel_ids) {
      await trx.deleteFrom('sigma_rule_channels').where('sigma_rule_id', '=', rule.id).execute();
      if (override.channel_ids.length > 0) {
        await trx
          .insertInto('sigma_rule_channels')
          .columns(['sigma_rule_id', 'channel_id'])
          .expression((eb) =>
            eb
              .selectFrom('notification_channels')
              .select([eb.val(rule.id).as('sigma_rule_id'), 'id'])
              .where('organization_id', '=', organizationId)
              .where('id', 'in', override.channel_ids!)
          )
          .execute();
      }
    }
    const tuning = trx.updateTable('sigma_rule_overrides').where('organization_id', '=', organizationId).where('sigma_rule_id', '=', rule.id);
    if (several) {
      await tuning
        .set({
          project_ids: scope, level: null, source_level: null, notes: null, email_recipients: null, channel_ids: null,
          notice_cooldown_seconds: null, updated_at: new Date(),
        })
        .execute();
    } else {
      await trx
        .deleteFrom('sigma_rule_overrides')
        .where('organization_id', '=', organizationId)
        .where('sigma_rule_id', '=', rule.id)
        .execute();
    }
  }
  return { nowhere };
}

/** The rule text with another level, whatever way it is written. */
function withLevel(text: string, level: SigmaLevel): string {
  const line = `level: ${level}`;
  const edited = /^level:.*$/m.test(text) ? text.replace(/^level:.*$/m, line) : `${text.trimEnd()}\n${line}\n`;
  if (SigmaParser.parse(edited).rule?.level === level) return edited;
  // Written as JSON, or with the level on more lines.
  return yaml.dump({ ...(loadYaml(text, { maxWrittenBytes: MAX_SOURCE_BYTES }) as object), level }, { lineWidth: -1, noRefs: true });
}

/** The source text with a new id, title and level. */
function copyYaml(row: Parameters<typeof reconstructYaml>[0] & { raw_yaml: string | null }): string {
  const source = row.raw_yaml ?? reconstructYaml(row);
  const line = (key: string, value: unknown) => yaml.dump({ [key]: value }, { lineWidth: -1 }).trimEnd();
  let text = source;
  for (const [key, value] of [['title', row.title], ['id', row.sigma_id], ['level', row.level]] as const) {
    if (!value) continue;
    const pattern = new RegExp(`^${key}:.*$`, 'm');
    text = pattern.test(text) ? text.replace(pattern, () => line(key, value)) : `${line(key, value)}\n${text}`;
  }
  const parsed = SigmaParser.parse(text).rule;
  return parsed && parsed.title === row.title && parsed.id === row.sigma_id ? text : reconstructYaml(row);
}

/**
 * Copy a rule into a custom one that can be edited in full, with what the
 * override changed and the exceptions. The copy is a draft, so that nothing is
 * detected twice until someone turns it on.
 */
export async function duplicateAsCustom(
  ruleId: string,
  organizationId: string,
  userId: string | null = null
): Promise<string> {
  const rule = await ownRule(ruleId, organizationId);
  const override = (await loadOverrides(organizationId, [ruleId])).get(ruleId);
  // A rule from before the upgrade is copied as the upgrade would leave it.
  const plan = isStale(rule) ? planRuleUpgrade(rule) : null;
  const detection = (plan?.detection ?? rule.detection) as typeof rule.detection;
  // A copy is a new rule: it cannot keep a count that is not applied.
  const support = ignoresCount(plan?.support.problems ?? rule.support_problems)
    ? checkRuleSupport({ logsource: rule.logsource, detection } as unknown as ParsedSigmaRule)
    : (plan?.support ?? storedRuleSupport(rule));
  const copy = {
    ...rule,
    detection,
    raw_yaml: plan?.rawYaml ?? rule.raw_yaml,
    sigma_id: crypto.randomUUID(),
    title: `${rule.title} (custom)`,
    level: override?.level ?? rule.level,
  };
  const scope = override?.project_ids;
  const text = keepAttribution(copyYaml(copy), rule);
  await assertRoomForRuleBytes(organizationId, loadedBytes({ ...rule, detection }), Buffer.byteLength(text));

  return db.transaction().execute(async (trx) => {
    const inserted = await trx
      .insertInto('sigma_rules')
      .values({
        organization_id: organizationId,
        // A custom rule has one project or all of them.
        project_id: scope ? (scope.length === 1 ? scope[0] : null) : rule.project_id,
        sigma_id: copy.sigma_id,
        title: copy.title,
        description: rule.description,
        author: rule.author,
        date: rule.date,
        level: copy.level,
        status: rule.status,
        logsource: rule.logsource,
        detection,
        email_recipients: override?.email_recipients ?? rule.email_recipients,
        notice_cooldown_seconds: override?.notice_cooldown_seconds ?? rule.notice_cooldown_seconds,
        alert_rule_id: null,
        ...supportColumns(support),
        state: 'draft',
        state_changed_at: new Date(),
        state_changed_by: userId,
        conversion_notes: support.supported ? `Copy of ${rule.title}` : unsupportedNotes(support),
        tags: rule.tags,
        mitre_tactics: rule.mitre_tactics,
        mitre_techniques: rule.mitre_techniques,
        category: rule.category,
        raw_yaml: text,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await recordVersion(trx, { organizationId, ruleId: inserted.id, yaml: text, origin: 'created', userId });

    const channelIds =
      override?.channel_ids ??
      (await trx.selectFrom('sigma_rule_channels').select('channel_id').where('sigma_rule_id', '=', ruleId).execute())
        .map((c) => c.channel_id);
    if (channelIds.length > 0) {
      await trx
        .insertInto('sigma_rule_channels')
        .columns(['sigma_rule_id', 'channel_id'])
        .expression((eb) =>
          eb
            .selectFrom('notification_channels')
            .select([eb.val(inserted.id).as('sigma_rule_id'), 'id'])
            .where('organization_id', '=', organizationId)
            .where('id', 'in', channelIds)
        )
        .execute();
    }

    const exceptions = await trx
      .selectFrom('sigma_rule_exceptions')
      .select(['conditions', 'reason', 'expires_at', 'created_by'])
      .where('organization_id', '=', organizationId)
      .where('sigma_rule_id', '=', ruleId)
      .execute();
    if (exceptions.length > 0) {
      await trx
        .insertInto('sigma_rule_exceptions')
        .values(exceptions.map((e) => ({
          ...e,
          conditions: JSON.stringify(e.conditions),
          organization_id: organizationId,
          sigma_rule_id: inserted.id,
        })))
        .execute();
    }
    return inserted.id;
  });
}
