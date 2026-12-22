import { db } from '../../database/connection.js';
import type { SigmaRuleState } from '@logtide/shared';
import { SigmaParser, isReservedPackSigmaId, RESERVED_PACK_SIGMA_ID_PREFIX } from './parser.js';
import { SigmaConverter } from './converter.js';
import { isRunning, type SigmaRuleRecord, type ParsedSigmaRule } from './types.js';
import type { SupportResult } from './support-check.js';
import { comesBack, ruleManagementService } from './rule-management-service.js';
import { checkRuleSupport, valueWarnings } from './support-check.js';
import { canRun, supportColumns, unsupportedNotes, SigmaRuleUnsupportedError } from './support-state.js';
import { ignoresCount } from './rule-upgrade.js';
import { assertRoomForRuleBytes } from './organization-size.js';
import { loadedBytes } from './rule-size.js';
import { closeStoppedAlerts, countRunningRules, switchOffWithin } from './rule-state.js';
import { recordVersion, yamlOf } from './rule-versions.js';

export interface ImportSigmaRuleInput {
  yaml: string;
  organizationId: string;
  projectId?: string;
  emailRecipients?: string[];
  createAlertRule?: boolean; // If false, only save Sigma rule without creating Alert Rule
  /** State it starts in, production by default. A rule that is not supported starts off, or as a draft. */
  state?: SigmaRuleState;
  userId?: string | null;
}

export interface ImportSigmaRuleResult {
  sigmaRule: SigmaRuleRecord;
  alertRule: any | null; // Raw database row from alert_rules table
  warnings: string[];
  errors: string[];
}

/** The state asked for, unless the engine cannot run the rule. */
export function startingState(wanted: SigmaRuleState, support: SupportResult): SigmaRuleState {
  return canRun(support) || !isRunning(wanted) ? wanted : 'off';
}

/** The repository would bring the rule back, so it can only be turned off. */
export class RuleFromRepositoryError extends Error {
  readonly statusCode = 409;

  constructor() {
    super('This rule comes from a git repository, which would bring it back. Turn it off instead, or remove it from the repository.');
    this.name = 'RuleFromRepositoryError';
  }
}

export class SigmaService {
  /**
   * Import a Sigma rule from YAML
   */
  async importSigmaRule(input: ImportSigmaRuleInput): Promise<ImportSigmaRuleResult> {
    // Step 1: Parse Sigma YAML
    const parseResult = SigmaParser.parse(input.yaml);

    if (!parseResult.rule) {
      return {
        sigmaRule: null as any,
        alertRule: null,
        warnings: [],
        errors: parseResult.errors,
      };
    }

    const sigmaRule = parseResult.rule;

    // Ids with the pack prefix identify detection pack rules (matched by id on
    // pack enable), so a user rule must not carry one.
    if (isReservedPackSigmaId(sigmaRule.id)) {
      return {
        sigmaRule: null as any,
        alertRule: null,
        warnings: [],
        errors: [
          `Sigma id "${sigmaRule.id}" is reserved: ids starting with "${RESERVED_PACK_SIGMA_ID_PREFIX}" belong to detection packs. Change the id of the rule.`,
        ],
      };
    }

    // Step 2: Generate conversion notes (for display purposes)
    const conversionResult = SigmaConverter.convert(sigmaRule, {
      organizationId: input.organizationId,
      projectId: input.projectId,
      emailRecipients: input.emailRecipients,
    });

    // A rule the engine cannot evaluate is saved, with the reason, but off.
    const support = checkRuleSupport(sigmaRule);

    // Step 3: Save Sigma Rule with notification settings
    // Sigma rules are now independent - they don't need alert rules
    const sigmaRecord = await this.saveSigmaRule(
      sigmaRule,
      input.organizationId,
      input.projectId,
      input.emailRecipients || [],
      null, // No alert_rule_id
      support,
      support.supported ? conversionResult.conversionNotes : unsupportedNotes(support),
      input.yaml,
      startingState(input.state ?? 'production', support),
      input.userId ?? null
    );

    return {
      sigmaRule: sigmaRecord,
      alertRule: null, // We no longer create alert rules for Sigma rules
      warnings: [
        ...conversionResult.warnings,
        ...support.problems.map((p) => p.message),
        ...valueWarnings(sigmaRule.detection),
      ],
      errors: [],
    };
  }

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
   * Save Sigma rule to database
   */
  private async saveSigmaRule(
    rule: ParsedSigmaRule,
    organizationId: string,
    projectId: string | undefined,
    emailRecipients: string[],
    alertRuleId: string | null,
    support: SupportResult,
    conversionNotes: string,
    rawYaml: string,
    state: SigmaRuleState,
    userId: string | null
  ): Promise<SigmaRuleRecord> {
    await assertRoomForRuleBytes(organizationId, loadedBytes(rule), Buffer.byteLength(rawYaml));
    // Extract MITRE tags
    const mitre = this.extractMitreTags(rule.tags);

    const record = await db.transaction().execute(async (trx) => {
      const row = await trx
        .insertInto('sigma_rules')
        .values({
          organization_id: organizationId,
          project_id: projectId || null,
          sigma_id: rule.id,
          title: rule.title,
          description: rule.description || null,
          author: rule.author || null,
          date: rule.date ? new Date(rule.date) : null,
          level: rule.level,
          status: rule.status,
          logsource: rule.logsource as any,
          detection: rule.detection as any,
          email_recipients: emailRecipients,
          alert_rule_id: alertRuleId,
          ...supportColumns(support),
          state,
          state_changed_at: new Date(),
          state_changed_by: userId,
          conversion_notes: conversionNotes,
          tags: rule.tags || null,
          mitre_tactics: mitre.tactics.length > 0 ? mitre.tactics : null,
          mitre_techniques: mitre.techniques.length > 0 ? mitre.techniques : null,
          raw_yaml: rawYaml,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await recordVersion(trx, { organizationId, ruleId: row.id, yaml: rawYaml, origin: 'created', userId });
      return row;
    });

    // Transform snake_case to camelCase for API response
    return {
      id: record.id,
      organizationId: record.organization_id,
      projectId: record.project_id,
      sigmaId: record.sigma_id,
      title: record.title,
      description: record.description,
      author: record.author,
      date: record.date,
      level: record.level,
      status: record.status,
      logsource: record.logsource,
      detection: record.detection,
      emailRecipients: record.email_recipients,
      webhookUrl: record.webhook_url,
      alertRuleId: record.alert_rule_id,
      conversionStatus: record.conversion_status,
      conversionNotes: record.conversion_notes,
      enabled: record.enabled,
      state: record.state,
      tags: record.tags,
      mitreTactics: record.mitre_tactics,
      mitreTechniques: record.mitre_techniques,
      createdAt: record.created_at,
      updatedAt: record.updated_at,
    } as unknown as SigmaRuleRecord;
  }

  /**
   * Get Sigma rules for an organization
   */
  async getSigmaRules(organizationId: string): Promise<SigmaRuleRecord[]> {
    const { rules } = await ruleManagementService.list({ organizationId });
    return rules as unknown as SigmaRuleRecord[];
  }

  /**
   * Get Sigma rule by ID
   */
  async getSigmaRuleById(
    id: string,
    organizationId: string
  ): Promise<SigmaRuleRecord | null> {
    const record = await db
      .selectFrom('sigma_rules')
      .selectAll()
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    if (!record) {
      return null;
    }

    // Transform snake_case to camelCase for API response
    return {
      id: record.id,
      organizationId: record.organization_id,
      projectId: record.project_id,
      sigmaId: record.sigma_id,
      title: record.title,
      description: record.description,
      author: record.author,
      date: record.date,
      level: record.level,
      status: record.status,
      logsource: record.logsource,
      detection: record.detection,
      emailRecipients: record.email_recipients,
      webhookUrl: record.webhook_url,
      alertRuleId: record.alert_rule_id,
      conversionStatus: record.conversion_status,
      conversionNotes: record.conversion_notes,
      enabled: record.enabled,
      state: record.state,
      supportProblems: record.support_problems ?? [],
      tags: record.tags,
      mitreTactics: record.mitre_tactics,
      mitreTechniques: record.mitre_techniques,
      createdAt: record.created_at,
      updatedAt: record.updated_at,
    } as unknown as SigmaRuleRecord;
  }

  /**
   * Replace the definition of a rule from edited YAML. Keeps sigma_id, state,
   * channels and exceptions; a definition the engine cannot evaluate switches a
   * running rule off. Returns false when the rule is not found in the
   * organization.
   */
  async updateRuleDefinition(
    id: string,
    organizationId: string,
    rule: ParsedSigmaRule,
    rawYaml: string,
    author: { userId: string | null; restoredFrom?: number } = { userId: null }
  ): Promise<boolean> {
    const mitre = this.extractMitreTags(rule.tags);
    const support = checkRuleSupport(rule);
    const stopped = await db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom('sigma_rules')
        .selectAll()
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .forUpdate()
        .executeTakeFirst();
      if (!current) return null;
      const growth = loadedBytes(rule) - loadedBytes(current);
      const longer = Buffer.byteLength(rawYaml) - Buffer.byteLength(current.raw_yaml ?? '');
      if (growth > 0 || longer > 0) await assertRoomForRuleBytes(organizationId, Math.max(growth, 0), Math.max(longer, 0));
      // Editing a rule that runs with its count ignored must not switch it off
      // by surprise: the edit is refused and the rule stays as it is.
      if (!support.supported && ignoresCount(current.support_problems)) {
        throw new SigmaRuleUnsupportedError(support.problems);
      }
      await trx
        .updateTable('sigma_rules')
        .set({
          ...supportColumns(support),
          ...(support.supported ? {} : { conversion_notes: unsupportedNotes(support) }),
          eval_error_count: 0,
          eval_error_message: null,
          eval_error_at: null,
          quiet_until: null,
          support_notice: null,
          title: rule.title,
          description: rule.description || null,
          author: rule.author || null,
          date: rule.date ? new Date(rule.date) : null,
          // The parser leaves both undefined when the YAML omits them, and Kysely
          // drops undefined keys, which would keep the old values.
          level: rule.level ?? 'medium',
          status: rule.status ?? null,
          logsource: rule.logsource as any,
          detection: rule.detection as any,
          tags: rule.tags || null,
          mitre_tactics: mitre.tactics.length > 0 ? mitre.tactics : null,
          mitre_techniques: mitre.techniques.length > 0 ? mitre.techniques : null,
          raw_yaml: rawYaml,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .execute();
      await recordVersion(trx, {
        organizationId,
        ruleId: id,
        yaml: rawYaml,
        origin: author.restoredFrom === undefined ? 'edited' : 'restored',
        restoredFrom: author.restoredFrom,
        userId: author.userId,
        previous: { yaml: yamlOf(current), updatedAt: current.updated_at },
      });
      // The engine only loads rules it can run: its state says so with the same write.
      return !support.supported && isRunning(current.state)
        ? switchOffWithin(trx, id, { organizationId, userId: author.userId })
        : [];
    });
    if (!stopped) return false;
    await closeStoppedAlerts(stopped);
    return true;
  }

  /** Rules in test or production (capability limit input). */
  async countActiveRules(organizationId: string): Promise<number> {
    return countRunningRules(organizationId);
  }

  /**
   * Delete Sigma rule (and optionally its associated alert rule)
   */
  async deleteSigmaRule(
    id: string,
    organizationId: string,
    deleteAlertRule: boolean = false
  ): Promise<void> {
    const rule = await this.getSigmaRuleById(id, organizationId);

    if (!rule) {
      throw new Error('Sigma rule not found');
    }

    const origin = await db
      .selectFrom('sigma_rules')
      .select(['repository_id', 'source_removed_at'])
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
    if (origin && comesBack(origin)) throw new RuleFromRepositoryError();

    // Delete associated alert rule if requested
    if (deleteAlertRule && rule.alertRuleId) {
      await db
        .deleteFrom('alert_rules')
        .where('id', '=', rule.alertRuleId)
        .where('organization_id', '=', organizationId)
        .execute();
    }

    // Delete Sigma rule
    await db
      .deleteFrom('sigma_rules')
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .execute();
  }
}
