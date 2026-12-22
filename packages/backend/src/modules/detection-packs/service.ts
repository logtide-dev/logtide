import { sql } from 'kysely';
import type { SigmaRuleState } from '@logtide/shared';
import { db } from '../../database/connection.js';
import { withLimitLock } from '../../capabilities/index.js';
import { notificationChannelsService } from '../notification-channels/service.js';
import { DETECTION_PACKS, getPackById } from './pack-definitions.js';
import { checkRuleSupport } from '../sigma/support-check.js';
import { canRun, storedRuleSupport, supportColumns } from '../sigma/support-state.js';
import { isStale, planRuleUpgrade } from '../sigma/rule-upgrade.js';
import { assertRoomForRules } from '../sigma/rule-state.js';
import { recordVersion, yamlOf } from '../sigma/rule-versions.js';
import { startingState } from '../sigma/service.js';
import { reconstructYaml } from '../sigma/yaml.js';
import { isRunning, type ParsedSigmaRule } from '../sigma/types.js';
import type {
  DetectionPackWithStatus,
  PackActivation,
  ThresholdMap,
} from './types.js';

/** Exact sigma ids of the rules a pack definition generates. */
function packSigmaIds(pack: { id: string; rules: Array<{ id: string }> }): string[] {
  return pack.rules.map((r) => `pack-${pack.id}-${r.id}`);
}

export class DetectionPackChannelsError extends Error {
  constructor() {
    super('One or more channels do not belong to this organization');
    this.name = 'DetectionPackChannelsError';
  }
}

export class DetectionPacksService {
  /**
   * Extract MITRE ATT&CK tactics and techniques from tags
   */
  private extractMitreTags(tags: string[] | undefined): {
    tactics: string[];
    techniques: string[];
  } {
    if (!tags || tags.length === 0) {
      return { tactics: [], techniques: [] };
    }

    const tactics: string[] = [];
    const techniques: string[] = [];

    for (const tag of tags) {
      const lowerTag = tag.toLowerCase();
      // MITRE technique pattern: attack.t1234 or attack.t1234.001
      if (/^attack\.t\d{4}(\.\d{3})?$/i.test(lowerTag)) {
        techniques.push(tag.replace('attack.', '').toUpperCase());
      }
      // MITRE tactic pattern: attack.tactic_name (not a technique)
      else if (lowerTag.startsWith('attack.') && !lowerTag.match(/^attack\.t\d/)) {
        tactics.push(tag.replace('attack.', ''));
      }
    }

    return { tactics, techniques };
  }

  /**
   * Get all available packs with their activation status for an organization
   */
  async listPacksWithStatus(organizationId: string): Promise<DetectionPackWithStatus[]> {
    // Get all activations for this org
    const activations = await db
      .selectFrom('detection_pack_activations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .execute();

    const activationMap = new Map(
      activations.map((a) => [a.pack_id, a])
    );

    // Get count of generated sigma rules per pack
    // Sigma rules from packs have sigma_id starting with 'pack-'
    const sigmaRules = await db
      .selectFrom('sigma_rules')
      .select(['sigma_id'])
      .where('organization_id', '=', organizationId)
      .where('sigma_id', 'like', 'pack-%')
      .execute();

    // Count only rules of the current definition (exact sigma ids), so rules
    // removed from a newer definition or look-alike user rules are not counted.
    const existingIds = new Set(sigmaRules.map((r) => r.sigma_id));
    const ruleCountByPack = new Map<string, number>();
    for (const pack of DETECTION_PACKS) {
      ruleCountByPack.set(pack.id, packSigmaIds(pack).filter((id) => existingIds.has(id)).length);
    }

    return DETECTION_PACKS.map((pack): DetectionPackWithStatus => {
      const activation = activationMap.get(pack.id);
      return {
        ...pack,
        enabled: activation?.enabled ?? false,
        activatedAt: activation?.activated_at ? new Date(activation.activated_at).toISOString() : null,
        customThresholds: (activation?.custom_thresholds as ThresholdMap | null) ?? null,
        generatedRulesCount: ruleCountByPack.get(pack.id) || 0,
      };
    });
  }

  /**
   * Get a single pack with status
   */
  async getPackWithStatus(
    organizationId: string,
    packId: string
  ): Promise<DetectionPackWithStatus | null> {
    const pack = getPackById(packId);
    if (!pack) return null;

    const activation = await db
      .selectFrom('detection_pack_activations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('pack_id', '=', packId)
      .executeTakeFirst();

    // Count generated sigma rules for this pack
    const result = await db
      .selectFrom('sigma_rules')
      .select((eb) => eb.fn.count('id').as('count'))
      .where('organization_id', '=', organizationId)
      .where('sigma_id', 'in', packSigmaIds(pack))
      .executeTakeFirst();

    return {
      ...pack,
      enabled: activation?.enabled ?? false,
      activatedAt: activation?.activated_at ? new Date(activation.activated_at).toISOString() : null,
      customThresholds: (activation?.custom_thresholds as ThresholdMap | null) ?? null,
      generatedRulesCount: Number(result?.count || 0),
    };
  }

  /**
   * Enable a pack for an organization
   * Creates Sigma rules from pack definition for SIEM integration, in
   * production, or in test with `startInTest`. Rules of an earlier activation
   * get the state they had when the pack was switched off; with `startInTest`
   * the ones that were in production come back in test.
   */
  async enablePack(
    organizationId: string,
    packId: string,
    customThresholds?: ThresholdMap,
    /** @deprecated Use channelIds instead */
    emailRecipients?: string[],
    /** @deprecated Use channelIds instead */
    webhookUrl?: string | null,
    channelIds?: string[],
    options: { startInTest?: boolean; userId?: string | null } = {}
  ): Promise<void> {
    const pack = getPackById(packId);
    if (!pack) {
      throw new Error(`Pack not found: ${packId}`);
    }

    const uniqueChannelIds = channelIds ? [...new Set(channelIds)] : undefined;
    // Validate before anything is written: a channel of another organization
    // must never get linked to this organization's rules.
    if (uniqueChannelIds && uniqueChannelIds.length > 0) {
      if (!(await notificationChannelsService.channelsBelongToOrg(uniqueChannelIds, organizationId))) {
        throw new DetectionPackChannelsError();
      }
    }

    // Default email to empty array if not provided (user can add later)
    const recipients = emailRecipients ?? [];

    // The cap check and the writes run under the per-organization limit lock,
    // like the other sigma paths, so concurrent enables cannot race past
    // sigma.max_active_rules.
    await withLimitLock(organizationId, 'sigma.max_active_rules', async () => {
      // Read under the lock so a concurrent enable or disable cannot slip in
      // between this check and the writes below.
      const existing = await db
        .selectFrom('detection_pack_activations')
        .select(['id', 'enabled'])
        .where('organization_id', '=', organizationId)
        .where('pack_id', '=', packId)
        .executeTakeFirst();

      if (existing?.enabled) {
        throw new Error(`Pack already enabled: ${packId}`);
      }

      // Rules generated by an earlier activation are kept across disable/enable
      // (they carry detection history, exceptions and channel links), so they
      // are re-enabled instead of inserted again. They are matched by the EXACT
      // sigma ids of the current definition, never by prefix: a rule that only
      // looks like a pack rule (or was removed from the definition) is not ours.
      const existingRules = await db
        .selectFrom('sigma_rules')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('sigma_id', 'in', packSigmaIds(pack))
        .execute();
      const existingBySigmaId = new Map(existingRules.map((r) => [r.sigma_id, r]));

      const started: SigmaRuleState = options.startInTest ? 'test' : 'production';
      const stateOf = (found: (typeof existingRules)[number] | undefined): SigmaRuleState => {
        if (!found) return started;
        // Someone changed it while the pack was off: that choice stays. A pack
        // switched off before states existed left no trace of the earlier one.
        const had = found.state !== 'off' ? found.state : found.state_before_pack_off ?? started;
        const wanted = had === 'production' ? started : had;
        // Edited by hand into something the engine cannot run: stays off.
        return found.raw_yaml ? startingState(wanted, storedRuleSupport(found)) : wanted;
      };

      // Only rules that start to run count against the cap.
      const toActivate = pack.rules.filter((rule) => {
        const found = existingBySigmaId.get(`pack-${packId}-${rule.id}`);
        return isRunning(stateOf(found)) && !(found && isRunning(found.state));
      }).length;

      await assertRoomForRules(organizationId, toActivate);

      try {
      await db.transaction().execute(async (trx) => {
        // Upsert activation record
        if (existing) {
          await trx
            .updateTable('detection_pack_activations')
            .set({
              enabled: true,
              custom_thresholds: customThresholds ?? null,
              updated_at: new Date(),
            })
            .where('id', '=', existing.id)
            .execute();
        } else {
          await trx
            .insertInto('detection_pack_activations')
            .values({
              organization_id: organizationId,
              pack_id: packId,
              enabled: true,
              custom_thresholds: customThresholds ?? null,
            })
            .execute();
        }

        for (const rule of pack.rules) {
          const override = customThresholds?.[rule.id];
          const level = override?.level ?? rule.level;
          const mitre = this.extractMitreTags(rule.tags);
          const sigmaId = `pack-${packId}-${rule.id}`;
          const found = existingBySigmaId.get(sigmaId);
          const state = stateOf(found);
          const stateColumns = {
            state,
            state_before_pack_off: null,
            ...(found?.state === state ? {} : { state_changed_at: new Date(), state_changed_by: options.userId ?? null }),
          };

          const definitionFields = {
            title: `[${pack.name}] ${rule.name}`,
            description: rule.description,
            author: pack.author ?? 'LogTide',
            level,
            status: rule.status,
            logsource: rule.logsource as any,
            detection: rule.detection as any,
            // A pack test holds every definition to "supported".
            ...supportColumns(
              checkRuleSupport({ logsource: rule.logsource, detection: rule.detection } as ParsedSigmaRule)
            ),
            conversion_notes: `Generated from Detection Pack: ${pack.name}`,
            ...stateColumns,
            tags: rule.tags ?? null,
            mitre_tactics: mitre.tactics.length > 0 ? mitre.tactics : null,
            mitre_techniques: mitre.techniques.length > 0 ? mitre.techniques : null,
            category: pack.category,
          };

          let sigmaRuleId: string;
          if (found && found.raw_yaml) {
            // The user edited this rule's YAML: the UI shows that YAML, so the
            // engine must keep running it. Only switch it on and apply the
            // threshold level when one was given.
            // A rule from before the upgrade is translated here, once.
            const plan = isStale(found) ? planRuleUpgrade(found) : null;
            const support = plan?.support ?? storedRuleSupport(found);
            await trx
              .updateTable('sigma_rules')
              .set({
                ...supportColumns(support),
                ...(plan && plan.detection !== found.detection
                  ? { detection: JSON.parse(JSON.stringify(plan.detection)) }
                  : {}),
                ...(plan?.rawYaml ? { raw_yaml: plan.rawYaml } : {}),
                ...stateColumns,
                ...(override?.level !== undefined ? { level: override.level } : {}),
                ...(emailRecipients !== undefined ? { email_recipients: recipients } : {}),
                ...(webhookUrl !== undefined ? { webhook_url: webhookUrl } : {}),
                updated_at: new Date(),
              })
              .where('id', '=', found.id)
              .where('organization_id', '=', organizationId)
              .execute();
            sigmaRuleId = found.id;
            if (plan?.rawYaml) {
              await recordVersion(trx, {
                organizationId,
                ruleId: found.id,
                yaml: plan.rawYaml,
                origin: 'upgrade',
                userId: options.userId ?? null,
                previous: { yaml: found.raw_yaml, updatedAt: found.updated_at },
              });
            }
          } else if (found) {
            await trx
              .updateTable('sigma_rules')
              .set({
                ...definitionFields,
                // Recipients and webhook are only touched when the caller passed them.
                ...(emailRecipients !== undefined ? { email_recipients: recipients } : {}),
                ...(webhookUrl !== undefined ? { webhook_url: webhookUrl } : {}),
                updated_at: new Date(),
              })
              .where('id', '=', found.id)
              .where('organization_id', '=', organizationId)
              .execute();
            sigmaRuleId = found.id;
            // A newer release may define the rule differently.
            await recordVersion(trx, {
              organizationId,
              ruleId: found.id,
              yaml: reconstructYaml({ ...found, ...definitionFields }),
              origin: 'pack',
              userId: options.userId ?? null,
              previous: { yaml: yamlOf(found), updatedAt: found.updated_at },
            });
          } else {
            const inserted = await trx
              .insertInto('sigma_rules')
              .values({
                ...definitionFields,
                organization_id: organizationId,
                project_id: null, // Pack rules are org-wide
                sigma_id: sigmaId,
                date: new Date(),
                email_recipients: recipients,
                webhook_url: webhookUrl ?? null,
                alert_rule_id: null,
              })
              .returning('id')
              .executeTakeFirstOrThrow();
            sigmaRuleId = inserted.id;
          }

          // Channel links: set when passed, kept as they are otherwise.
          if (uniqueChannelIds !== undefined) {
            await trx
              .deleteFrom('sigma_rule_channels')
              .where('sigma_rule_id', '=', sigmaRuleId)
              .execute();
            for (const channelId of uniqueChannelIds) {
              await trx
                .insertInto('sigma_rule_channels')
                .values({ sigma_rule_id: sigmaRuleId, channel_id: channelId })
                .execute();
            }
          }
        }
      });
      } catch (err) {
        // Another request inserted the activation first: same outcome as the check above.
        if ((err as { code?: string } | null)?.code === '23505') {
          throw new Error(`Pack already enabled: ${packId}`);
        }
        throw err;
      }
    });
  }

  /**
   * Disable a pack for an organization
   * Turns the generated Sigma rules off but keeps them, so detection history,
   * exceptions and channel links survive a later enable.
   */
  async disablePack(organizationId: string, packId: string, userId: string | null = null): Promise<void> {
    const pack = getPackById(packId);
    if (!pack) {
      throw new Error(`Pack not found: ${packId}`);
    }

    // Same lock as enable, so a disable cannot interleave with an enable's
    // limit count and writes.
    await withLimitLock(organizationId, 'sigma.max_active_rules', async () => {
      // Check if pack is actually enabled
      const existing = await db
        .selectFrom('detection_pack_activations')
        .select(['id', 'enabled'])
        .where('organization_id', '=', organizationId)
        .where('pack_id', '=', packId)
        .executeTakeFirst();

      if (!existing || !existing.enabled) {
        throw new Error(`Pack is not enabled: ${packId}`);
      }

      await db.transaction().execute(async (trx) => {
        // Update activation record
        await trx
          .updateTable('detection_pack_activations')
          .set({
            enabled: false,
            updated_at: new Date(),
          })
          .where('organization_id', '=', organizationId)
          .where('pack_id', '=', packId)
          .execute();

        // Keep the rules but stop evaluating them. The prefix match is enough
        // here (it only turns rules off) and also covers rules removed from a
        // newer pack definition.
        await trx
          .updateTable('sigma_rules')
          .set({
            // The state each one had, for the next time the pack is switched on.
            state_before_pack_off: sql<SigmaRuleState>`state`,
            state: 'off',
            state_changed_at: sql<Date>`CASE WHEN state = 'off' THEN state_changed_at ELSE now() END`,
            state_changed_by: sql<string | null>`CASE WHEN state = 'off' THEN state_changed_by ELSE ${userId}::uuid END`,
            updated_at: new Date(),
          })
          .where('organization_id', '=', organizationId)
          .where('sigma_id', 'like', `pack-${packId}-%`)
          .execute();
      });
    });
  }

  /**
   * Update thresholds/settings for an enabled pack
   */
  async updatePackThresholds(
    organizationId: string,
    packId: string,
    customThresholds: ThresholdMap
  ): Promise<void> {
    const pack = getPackById(packId);
    if (!pack) {
      throw new Error(`Pack not found: ${packId}`);
    }

    await db.transaction().execute(async (trx) => {
      // Update activation record with new thresholds
      await trx
        .updateTable('detection_pack_activations')
        .set({
          custom_thresholds: customThresholds,
          updated_at: new Date(),
        })
        .where('organization_id', '=', organizationId)
        .where('pack_id', '=', packId)
        .execute();

      // Update each Sigma rule with new level if specified
      for (const rule of pack.rules) {
        const override = customThresholds[rule.id];
        if (!override) continue;

        const updates: Record<string, unknown> = { updated_at: new Date() };
        if (override.level !== undefined) updates.level = override.level;
        if (override.emailEnabled !== undefined) {
          // Enable/disable email by clearing or keeping recipients
          // (Note: this is a simplified approach, actual recipients come from enablePack)
        }

        if (Object.keys(updates).length > 1) { // More than just updated_at
          await trx
            .updateTable('sigma_rules')
            .set(updates)
            .where('organization_id', '=', organizationId)
            .where('sigma_id', '=', `pack-${packId}-${rule.id}`)
            .execute();
        }
      }
    });
  }

  /**
   * Get activation record
   */
  async getActivation(
    organizationId: string,
    packId: string
  ): Promise<PackActivation | null> {
    const row = await db
      .selectFrom('detection_pack_activations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('pack_id', '=', packId)
      .executeTakeFirst();

    if (!row) return null;

    return {
      id: row.id,
      organizationId: row.organization_id,
      packId: row.pack_id,
      enabled: row.enabled,
      customThresholds: (row.custom_thresholds as ThresholdMap | null) ?? null,
      activatedAt: new Date(row.activated_at),
      updatedAt: new Date(row.updated_at),
    };
  }
}

export const detectionPacksService = new DetectionPacksService();
