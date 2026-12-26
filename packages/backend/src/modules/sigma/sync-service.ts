/**
 * Sigma Sync Service
 *
 * Orchestrates importing Sigma rules from SigmaHQ repository
 */

import { sigmahqClient, type SigmaRuleFile } from './github-client.js';
import { checkRuleSupport, SigmaParser } from '@logtide/sigma-engine/internals';
import { isReservedPackSigmaId, RESERVED_PACK_SIGMA_ID_PREFIX } from './pack-ids.js';
import { SigmaConverter } from './converter.js';
import { MITREMapper } from './mitre-mapper.js';
import { techniqueAliases } from '@logtide/shared';
import { tacticSpellings } from '../siem/attack/read.js';
import { db } from '../../database/connection.js';
import { sql } from 'kysely';
import { CapabilityError } from '../../capabilities/errors.js';
import { withLimitLockWhenCapped } from '../../capabilities/index.js';
import type { SigmaRuleState } from '@logtide/shared';
import { startingState } from './service.js';
import { alertsService } from '../alerts/service.js';
import { assertRoomForRules, closeStoppedAlerts, switchOffWithin } from './rule-state.js';
import { assertRoomForRuleBytes } from './organization-size.js';
import { trySamples, type SampleRun } from './rule-samples.js';
import { recordVersion, yamlOf } from './rule-versions.js';
import { isRunning } from './types.js';
import { planSourceUpdate, supportColumns, unsupportedNotes } from './support-state.js';
import { UPGRADE_QUIET_MS } from './rule-upgrade.js';
import { saveSyncRun, type SyncEntry } from './sync-results.js';
import type { SourceChange } from './sources/diff.js';
import { textHash } from './sources/rule-files.js';
import { storedReleases } from './sources/sigmahq-releases.js';
import { claimSigmaHQ, sigmahqRow } from './sources/sigmahq-source.js';
import { isFromLaterCommit } from './sources/stored-rules.js';

export interface SyncOptions {
  organizationId: string;
  projectId?: string;
  category?: string; // Legacy: single category (deprecated)
  selection?: {
    // New: granular selection
    categories?: string[]; // Array of category paths
    rules?: string[]; // Array of individual rule paths
  };
  limit?: number; // Max rules to import
  autoCreateAlerts?: boolean; // Create alert rules automatically
  emailRecipients?: string[];
  onProgress?: (current: number, total: number, ruleName: string) => void;
  /**
   * What to do when the org's sigma.max_active_rules limit would be exceeded.
   * 'abort' (default): throw CapabilityError before any insert (atomic, used by routes).
   * 'skip-new': skip importing new rules, process only updates to existing rules.
   */
  onLimitExceeded?: 'abort' | 'skip-new';
  /** State of the rules it adds: test by default. Rules already there keep theirs. */
  initialState?: SigmaRuleState;
  userId?: string | null;
}

export interface SyncResult {
  success: boolean;
  imported: number;
  failed: number;
  skipped: number;
  skippedNewRules?: number;
  /** Rules imported but off because the engine cannot evaluate them. */
  unsupported: number;
  errors: Array<{ rule: string; error: string }>;
  warnings: string[];
  commitHash: string;
}

export interface SyncStatus {
  organizationId: string;
  lastSyncedAt: Date | null;
  totalRules: number;
  syncedRules: number;
  failedRules: number;
  nextScheduledSync: Date | null;
}

export class SigmaSyncService {
  /**
   * Imports rules of the current SigmaHQ release, and updates those of the
   * selection already imported. The nightly update of the rules an organization
   * has is in sources/sync.ts; the two never run at once for one organization.
   */
  async syncFromSigmaHQ(options: SyncOptions): Promise<SyncResult> {
    const claim = await claimSigmaHQ(options.organizationId);
    try {
      return await this.importRules({ ...options, initialState: options.initialState ?? claim.row.initial_state });
    } finally {
      await claim.release();
    }
  }

  private async importRules(options: SyncOptions): Promise<SyncResult> {
    const {
      organizationId,
      projectId,
      category,
      selection,
      limit,
      autoCreateAlerts = true,
      emailRecipients = [],
      onProgress,
      onLimitExceeded = 'abort',
      initialState = 'test',
      userId = null,
    } = options;

    console.log(`[SigmaSync] Starting sync for organization ${organizationId}`);
    console.log(`[SigmaSync] Category: ${category || 'N/A'}, Selection: ${selection ? `${selection.categories?.length ?? 0} categories, ${selection.rules?.length ?? 0} rules` : 'N/A'}, Limit: ${limit || 'NONE'}`);

    const result: SyncResult = {
      success: true,
      imported: 0,
      failed: 0,
      skipped: 0,
      unsupported: 0,
      errors: [],
      warnings: [],
      commitHash: '',
    };
    const startedAt = new Date();
    const entries: SyncEntry[] = [];
    const changes: SourceChange[] = [];
    const saveRun = async () => {
      for (const e of result.errors) entries.push({ status: 'error', rule: e.rule, message: e.error });
      try {
        await saveSyncRun({
          organizationId,
          projectId,
          commitHash: result.commitHash,
          success: result.success,
          imported: result.imported,
          failed: result.failed,
          skipped: result.skipped,
          startedAt,
          entries,
          changes,
          startedBy: userId,
        });
      } catch (error) {
        console.error('[SigmaSync] Could not save the sync result:', error);
      }
    };

    try {
      await assertRoomForRuleBytes(organizationId, 0);
      // Get latest commit hash for versioning
      result.commitHash = await sigmahqClient.getLatestCommit();
      console.log(`[SigmaSync] Latest commit: ${result.commitHash}`);

      // Fetch rules from SigmaHQ
      let ruleFiles: SigmaRuleFile[] = [];
      // Each path once, taken as it is read: an entry repeated costs nothing more.
      const picked = new Map<string, SigmaRuleFile>();

      // New: Granular selection (categories + individual rules)
      if (selection && (selection.categories?.length || selection.rules?.length)) {
        console.log(`[SigmaSync] Using granular selection`);

        // 1. Fetch all rules from selected categories
        if (selection.categories && selection.categories.length > 0) {
          const categories = new Set(selection.categories);
          console.log(`[SigmaSync] Fetching ${categories.size} categories`);
          for (const cat of categories) {
            const catRules = await sigmahqClient.fetchRulesByCategory(cat);
            console.log(`[SigmaSync] Category ${cat}: ${catRules.length} rules`);
            for (const rule of catRules) picked.set(rule.path, rule);
          }
        }

        // 2. Fetch individual rules
        if (selection.rules && selection.rules.length > 0) {
          const rules = new Set(selection.rules);
          console.log(`[SigmaSync] Adding ${rules.size} individual rules`);
          for (const rulePath of rules) {
            // Create SigmaRuleFile object from path
            const fileName = rulePath.split('/').pop() || rulePath;
            const relativePath = rulePath.replace(/^rules\//, '');
            const categoryName = relativePath.split('/').slice(0, -1).join('/');

            if (picked.has(rulePath)) continue;
            picked.set(rulePath, {
              path: rulePath,
              name: fileName,
              category: categoryName,
              downloadUrl: `https://raw.githubusercontent.com/SigmaHQ/sigma/master/${rulePath}`,
              sha: '', // Will be fetched on download
            });
          }
        }

        ruleFiles = [...picked.values()];
      } else if (category) {
        // Legacy: Single category
        console.log(`[SigmaSync] Fetching rules from category: ${category}`);
        ruleFiles = await sigmahqClient.fetchRulesByCategory(category);
      } else {
        // Fetch ALL rules
        console.log(`[SigmaSync] Fetching ALL rules (this may take a while)...`);
        ruleFiles = await sigmahqClient.fetchAllRules();
      }

      // Apply limit if specified
      if (limit && limit > 0) {
        ruleFiles = ruleFiles.slice(0, limit);
      }

      console.log(`[SigmaSync] Found ${ruleFiles.length} rules to process`);

      // Pre-check the whole batch so a partial sync never applies (WS2)
      // Count only rules that don't already exist, when they are going to run.
      if (ruleFiles.length > 0 && isRunning(initialState)) {
        const existingPaths = await db
          .selectFrom('sigma_rules')
          .select('sigmahq_path')
          .where('organization_id', '=', organizationId)
          .where('sigmahq_path', 'is not', null)
          .execute();
        const existingPathSet = new Set(existingPaths.map((r) => r.sigmahq_path as string));
        const newRuleFiles = ruleFiles.filter((r) => !existingPathSet.has(r.path));
        const plannedCount = newRuleFiles.length;

        if (plannedCount > 0) {
          let limitExceeded = false;
          try {
            await assertRoomForRules(organizationId, plannedCount);
          } catch (err) {
            if (err instanceof CapabilityError) {
              if (onLimitExceeded === 'abort') {
                throw err;
              }
              // skip-new: process only updates to already-imported rules
              limitExceeded = true;
            } else {
              throw err;
            }
          }

          if (limitExceeded) {
            result.skippedNewRules = plannedCount;
            result.warnings.push(
              `sigma.max_active_rules limit reached, new rule imports skipped`
            );
            entries.push({
              status: 'warning',
              rule: 'SYNC_PROCESS',
              message: `sigma.max_active_rules limit reached, ${plannedCount} new rules skipped`,
            });
            console.log(`[SigmaSync] Limit reached for org ${organizationId}: skipping ${plannedCount} new rules, processing updates only`);
            // Filter ruleFiles down to only existing paths
            ruleFiles = ruleFiles.filter((r) => existingPathSet.has(r.path));
          }
        }
      }

      const release = (await storedReleases()).find((r) => r.tag === result.commitHash);

      // Process each rule
      const samples: SampleRun = { full: false };
      for (let i = 0; i < ruleFiles.length; i++) {
        const ruleFile = ruleFiles[i];

        if (onProgress) {
          onProgress(i + 1, ruleFiles.length, ruleFile.name);
        }

        try {
          // Check if rule already exists (by sigmahq_path)
          const existing = await db
            .selectFrom('sigma_rules')
            .selectAll()
            .where('organization_id', '=', organizationId)
            .where('sigmahq_path', '=', ruleFile.path)
            .executeTakeFirst();

          // Skip if already imported with same commit
          if (existing && (existing.sigmahq_commit === result.commitHash || isFromLaterCommit(existing, release?.publishedAt ?? null))) {
            console.log(`[SigmaSync] Skipping (already synced): ${ruleFile.name}`);
            result.skipped++;
            continue;
          }

          // Fetch YAML content
          const yamlContent = await sigmahqClient.fetchRule(ruleFile.downloadUrl);

          // Parse Sigma rule
          const parseResult = SigmaParser.parse(yamlContent);

          if (!parseResult.rule) {
            result.failed++;
            result.errors.push({
              rule: ruleFile.name,
              error: parseResult.errors.join(', ') || 'Failed to parse YAML',
            });
            continue;
          }

          const sigmaRule = parseResult.rule;

          if (isReservedPackSigmaId(sigmaRule.id)) {
            console.warn(
              `[SigmaSync] Skipping ${ruleFile.name}: id "${sigmaRule.id}" uses the reserved "${RESERVED_PACK_SIGMA_ID_PREFIX}" prefix`
            );
            result.skipped++;
            continue;
          }

          // Extract MITRE data from tags
          const mitre = MITREMapper.parseFromTags(sigmaRule.tags || []);

          // Convert to LogTide Alert Rule (if enabled)
          // Note: We ALWAYS create Alert Rules (even for complex rules) to store
          // notification settings (email, webhook). The Detection Engine handles
          // all Sigma features, so no need to distinguish simple vs complex.
          let alertRuleId: string | undefined;
          let conversionNotes = '';
          const plan = existing
            ? planSourceUpdate({ ...existing, sigmahq_path: ruleFile.path }, sigmaRule)
            : null;
          const support = plan?.support ?? checkRuleSupport(sigmaRule);

          // A rule that already has an alert rule keeps it untouched (recipients,
          // webhook, threshold): a resync must not add a second one or reset it.
          const hasAlertRule = !!existing?.alert_rule_id;

          const state = existing?.state ?? startingState(initialState, support);

          // An unsupported rule gets no alert rule: it would fire on every log.
          if (autoCreateAlerts && !hasAlertRule && support.supported) {
            const conversion = SigmaConverter.convert(sigmaRule, {
              organizationId,
              projectId,
              emailRecipients,
            });

            conversionNotes = conversion.conversionNotes;

            if (conversion.warnings.length > 0) {
              result.warnings.push(...conversion.warnings);
              for (const message of conversion.warnings) {
                entries.push({ status: 'warning', rule: ruleFile.name, title: sigmaRule.title, message });
              }
            }

            // Create alert rule if conversion succeeded
            if (conversion.success && conversion.alertRule) {
              const alertResult = await db
                .insertInto('alert_rules')
                .values({
                  organization_id: organizationId,
                  project_id: projectId || null,
                  name: conversion.alertRule.name,
                  // It follows the state of the rule (rule-state.ts).
                  enabled: conversion.alertRule.enabled && state === 'production',
                  service: conversion.alertRule.service || null,
                  level: conversion.alertRule.level as ('debug' | 'info' | 'warn' | 'error' | 'critical')[],
                  threshold: conversion.alertRule.threshold,
                  time_window: conversion.alertRule.timeWindow,
                  email_recipients: conversion.alertRule.emailRecipients,
                  metadata: conversion.alertRule.metadata || null,
                })
                .returning(['id'])
                .executeTakeFirst();

              alertRuleId = alertResult?.id;
            }
          }

          const alertPaused = !!alertRuleId && state !== 'production';
          let sigmaRuleId: string;

          // Update existing or insert new sigma_rule
          if (existing) {
            sigmaRuleId = existing.id;
            const stopped = await db.transaction().execute(async (trx) => {
              await trx
                .updateTable('sigma_rules')
                .set({
                  title: sigmaRule.title,
                  description: sigmaRule.description || null,
                  author: sigmaRule.author || null,
                  date: sigmaRule.date ? new Date(sigmaRule.date) : null,
                  level: sigmaRule.level || null,
                  status: sigmaRule.status || null,
                  logsource: JSON.parse(JSON.stringify(sigmaRule.logsource)),
                  detection: JSON.parse(JSON.stringify(sigmaRule.detection)),
                  ...(hasAlertRule ? {} : { email_recipients: emailRecipients }),
                  tags: sigmaRule.tags || null,
                  mitre_tactics: mitre.tactics.length > 0 ? mitre.tactics : null,
                  mitre_techniques: mitre.techniques.length > 0 ? mitre.techniques : null,
                  sigmahq_path: ruleFile.path,
                  sigmahq_commit: result.commitHash,
                  raw_yaml: yamlContent,
                  source_hash: textHash(yamlContent),
                  source_removed_at: null,
                  last_synced_at: new Date(),
                  ...supportColumns(support),
                  // Notes describe the alert rule: keep them when it was not re-created.
                  ...(hasAlertRule ? {} : { conversion_notes: conversionNotes || null }),
                  ...(hasAlertRule && existing.support_problems ? { conversion_notes: null } : {}),
                  ...(support.supported ? {} : { conversion_notes: unsupportedNotes(support) }),
                  ...(plan?.switchOff ? { support_notice: 'disabled' as const } : {}),
                  ...(plan?.quiet
                    ? { quiet_until: new Date(Date.now() + UPGRADE_QUIET_MS), support_notice: 'quiet' as const }
                    : {}),
                  ...(plan?.startsIgnoring ? { support_notice: 'ignores_count' as const } : {}),
                  // Only set alert_rule_id when we just created one; otherwise
                  // leave the existing value alone (don't clobber with the
                  // sigma_rule's own id — that column is a FK to alert_rules).
                  ...(alertRuleId ? { alert_rule_id: alertRuleId, linked_alert_paused: alertPaused } : {}),
                  updated_at: new Date(),
                })
                .where('id', '=', existing.id)
                .where('organization_id', '=', organizationId)
                .execute();
              await recordVersion(trx, {
                organizationId,
                ruleId: existing.id,
                yaml: yamlContent,
                origin: 'synced',
                sourceCommit: result.commitHash,
                userId,
                previous: { yaml: yamlOf(existing), updatedAt: existing.updated_at },
              });
              // Its linked alert rule is paused with it.
              return plan?.switchOff ? switchOffWithin(trx, existing.id, { organizationId, userId: null }) : [];
            });
            await closeStoppedAlerts(stopped);
            const { failing, total } = await trySamples(existing.id, organizationId, { run: samples });
            if (failing > 0) {
              entries.push({
                status: 'warning',
                rule: ruleFile.name,
                title: sigmaRule.title,
                sigmaRuleId,
                message: `${failing} of ${total} sample logs no longer behave as expected`,
              });
            }

            console.log(`[SigmaSync] Updated: ${ruleFile.name}`);
          } else {
            const insert = (state: SigmaRuleState) => db.transaction().execute(async (trx) => {
              // Added switched off after all: the alert rule made for it does not run either.
              const alertPaused = !!alertRuleId && state !== 'production';
              const stopped = alertPaused ? await alertsService.switchWithin(trx, alertRuleId!, organizationId, false) : null;
              const row = await trx
                .insertInto('sigma_rules')
                .values({
                  organization_id: organizationId,
                  project_id: projectId || null,
                  sigma_id: sigmaRule.id || null,
                  title: sigmaRule.title,
                  description: sigmaRule.description || null,
                  author: sigmaRule.author || null,
                  date: sigmaRule.date ? new Date(sigmaRule.date) : null,
                  level: sigmaRule.level || null,
                  status: sigmaRule.status || null,
                  logsource: JSON.parse(JSON.stringify(sigmaRule.logsource)),
                  detection: JSON.parse(JSON.stringify(sigmaRule.detection)),
                  email_recipients: emailRecipients,
                  tags: sigmaRule.tags || null,
                  mitre_tactics: mitre.tactics.length > 0 ? mitre.tactics : null,
                  mitre_techniques: mitre.techniques.length > 0 ? mitre.techniques : null,
                  sigmahq_path: ruleFile.path,
                  sigmahq_commit: result.commitHash,
                  raw_yaml: yamlContent,
                  source_hash: textHash(yamlContent),
                  last_synced_at: new Date(),
                  ...supportColumns(support),
                  state,
                  state_changed_at: new Date(),
                  state_changed_by: userId,
                  linked_alert_paused: alertPaused,
                  conversion_notes: support.supported ? conversionNotes || null : unsupportedNotes(support),
                  alert_rule_id: alertRuleId || null,
                })
                .returning('id')
                .executeTakeFirstOrThrow();
              await recordVersion(trx, {
                organizationId,
                ruleId: row.id,
                yaml: yamlContent,
                origin: 'created',
                sourceCommit: result.commitHash,
                userId,
              });
              return { id: row.id, stopped };
            });
            // The whole selection was counted before starting. Someone may have
            // turned on other rules since: count again, holding the lock for
            // this rule only, so that nobody else waits for the whole import.
            let full = false;
            const inserted = !isRunning(state)
              ? await insert(state)
              : await withLimitLockWhenCapped(organizationId, 'sigma.max_active_rules', async () => {
                  try {
                    await assertRoomForRules(organizationId, 1);
                  } catch (error) {
                    if (!(error instanceof CapabilityError)) throw error;
                    full = true;
                  }
                  return insert(full ? 'off' : state);
                });
            sigmaRuleId = inserted.id;
            if (inserted.stopped) await closeStoppedAlerts([inserted.stopped]);
            if (full) {
              const message = "Added switched off: the plan's limit of active rules was reached during this import.";
              result.warnings.push(`${sigmaRule.title}: ${message}`);
              entries.push({ status: 'warning', rule: ruleFile.name, title: sigmaRule.title, sigmaRuleId, message });
            }

            console.log(`[SigmaSync] Imported: ${ruleFile.name}`);
          }

          if (!support.supported) {
            result.unsupported++;
            entries.push({
              status: 'unsupported',
              rule: ruleFile.name,
              title: sigmaRule.title,
              sigmaRuleId,
              message:
                (plan?.switchOff ? 'Switched off by this sync. ' : '') + support.problems.map((p) => p.message).join('; '),
            });
          }

          changes.push({
            kind: existing ? 'changed' : 'added',
            path: ruleFile.path,
            previousPath: null,
            position: 0,
            sigmaId: sigmaRule.id || null,
            title: sigmaRule.title,
            ruleId: sigmaRuleId,
            beforeYaml: existing ? yamlOf(existing) : null,
            afterYaml: yamlContent,
            message: null,
          });
          result.imported++;
        } catch (error) {
          console.error('[SigmaSync] Error processing %s:', ruleFile.name, error);
          result.failed++;
          result.errors.push({
            rule: ruleFile.name,
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        }
      }

      console.log(`[SigmaSync] Sync completed: ${result.imported} imported, ${result.failed} failed, ${result.skipped} skipped`);
      await saveRun();

      return result;
    } catch (error) {
      // Let CapabilityError propagate so the route handler can return 403.
      if (error instanceof CapabilityError) {
        throw error;
      }
      console.error('[SigmaSync] Sync failed:', error);
      result.success = false;
      result.errors.push({
        rule: 'SYNC_PROCESS',
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      await saveRun();
      return result;
    }
  }

  /**
   * Get available categories from SigmaHQ
   */
  async getCategories() {
    return await sigmahqClient.getCategories();
  }

  /**
   * Get sync status for an organization
   */
  async getSyncStatus(organizationId: string): Promise<SyncStatus> {
    const stats = await db
      .selectFrom('sigma_rules')
      .select([
        db.fn.count('id').as('total_rules'),
        sql<number>`count(*) FILTER (WHERE sigmahq_path IS NOT NULL)`.as('sigmahq_rules'),
        sql<Date | null>`max(last_synced_at) FILTER (WHERE repository_id IS NULL)`.as('last_synced_at'),
      ])
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    const failedCount = await db
      .selectFrom('sigma_rules')
      .select(db.fn.count('id').as('count'))
      .where('organization_id', '=', organizationId)
      .where('conversion_status', '=', 'failed')
      .executeTakeFirst();

    // Real dates: when SigmaHQ was last read for this organization, and when it will be.
    const source = Number(stats?.sigmahq_rules ?? 0) > 0 ? await sigmahqRow(organizationId) : null;
    const lastSynced = source?.last_success_at ?? stats?.last_synced_at;

    return {
      organizationId,
      lastSyncedAt: lastSynced ? new Date(lastSynced) : null,
      totalRules: Number(stats?.total_rules || 0),
      syncedRules: Number(stats?.total_rules || 0) - Number(failedCount?.count || 0),
      failedRules: Number(failedCount?.count || 0),
      nextScheduledSync: source?.enabled && source.next_check_at ? new Date(source.next_check_at) : null,
    };
  }

  /**
   * Search Sigma rules by MITRE technique
   */
  async searchByMITRETechnique(
    organizationId: string,
    techniqueId: string
  ) {
    const rules = await db
      .selectFrom('sigma_rules')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where(sql<boolean>`${sql.ref('mitre_techniques')} && ${techniqueAliases(techniqueId)}::text[]`)
      .execute();

    return rules;
  }

  /**
   * Search Sigma rules by MITRE tactic
   */
  async searchByMITRETactic(
    organizationId: string,
    tacticName: string
  ) {
    const rules = await db
      .selectFrom('sigma_rules')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where(sql<boolean>`${sql.ref('mitre_tactics')} && ${tacticSpellings(tacticName)}::text[]`)
      .execute();

    return rules;
  }

  /**
   * Search Sigma rules by tag
   */
  async searchByTag(organizationId: string, tag: string) {
    const rules = await db
      .selectFrom('sigma_rules')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where(sql<boolean>`${sql.ref('tags')} @> ARRAY[${tag}]::text[]`)
      .execute();

    return rules;
  }
}

export const sigmaSyncService = new SigmaSyncService();
