import { db } from '../../database/connection.js';
import { SigmaParser, isReservedPackSigmaId, RESERVED_PACK_SIGMA_ID_PREFIX } from './parser.js';
import { SigmaConverter } from './converter.js';
import type { SigmaRuleRecord, ParsedSigmaRule } from './types.js';
import type { SupportResult } from './support-check.js';
import { ruleManagementService } from './rule-management-service.js';
import { checkRuleSupport, valueWarnings } from './support-check.js';
import { canRun, storedRuleSupport, supportColumns, unsupportedNotes, SigmaRuleUnsupportedError } from './support-state.js';
import { ignoresCount } from './rule-upgrade.js';

export interface ImportSigmaRuleInput {
  yaml: string;
  organizationId: string;
  projectId?: string;
  emailRecipients?: string[];
  webhookUrl?: string;
  createAlertRule?: boolean; // If false, only save Sigma rule without creating Alert Rule
}

export interface ImportSigmaRuleResult {
  sigmaRule: SigmaRuleRecord;
  alertRule: any | null; // Raw database row from alert_rules table
  warnings: string[];
  errors: string[];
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
      webhookUrl: input.webhookUrl,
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
      input.webhookUrl || null,
      null, // No alert_rule_id
      support,
      support.supported ? conversionResult.conversionNotes : unsupportedNotes(support),
      input.yaml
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
    webhookUrl: string | null,
    alertRuleId: string | null,
    support: SupportResult,
    conversionNotes: string,
    rawYaml: string
  ): Promise<SigmaRuleRecord> {
    // Extract MITRE tags
    const mitre = this.extractMitreTags(rule.tags);

    const record = await db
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
        webhook_url: webhookUrl,
        alert_rule_id: alertRuleId,
        ...supportColumns(support),
        enabled: support.supported,
        conversion_notes: conversionNotes,
        tags: rule.tags || null,
        mitre_tactics: mitre.tactics.length > 0 ? mitre.tactics : null,
        mitre_techniques: mitre.techniques.length > 0 ? mitre.techniques : null,
        raw_yaml: rawYaml,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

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
   * Get the enabled state of a rule (org-scoped). Returns undefined if not found.
   */
  async getRuleEnabledState(
    id: string,
    organizationId: string
  ): Promise<{ enabled: boolean } | undefined> {
    return db
      .selectFrom('sigma_rules')
      .select('enabled')
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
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
      supportProblems: record.support_problems ?? [],
      tags: record.tags,
      mitreTactics: record.mitre_tactics,
      mitreTechniques: record.mitre_techniques,
      createdAt: record.created_at,
      updatedAt: record.updated_at,
    } as unknown as SigmaRuleRecord;
  }

  /**
   * Toggle enabled status for a Sigma rule
   */
  async toggleSigmaRule(
    id: string,
    organizationId: string,
    enabled: boolean
  ): Promise<SigmaRuleRecord | null> {
    if (enabled) {
      const current = await db
        .selectFrom('sigma_rules')
        .selectAll()
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .executeTakeFirst();
      if (!current) return null;
      const support = storedRuleSupport(current);
      if (!canRun(support)) throw new SigmaRuleUnsupportedError(support.problems);
    }

    const record = await db
      .updateTable('sigma_rules')
      .set({ enabled, updated_at: new Date() })
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .returningAll()
      .executeTakeFirst();

    if (!record) {
      return null;
    }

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
      createdAt: record.created_at,
      updatedAt: record.updated_at,
    } as unknown as SigmaRuleRecord;
  }

  /**
   * Replace the definition of a rule from edited YAML. Keeps sigma_id,
   * enabled, channels and exceptions. Returns false when the rule is not
   * found in the organization.
   */
  async updateRuleDefinition(
    id: string,
    organizationId: string,
    rule: ParsedSigmaRule,
    rawYaml: string
  ): Promise<boolean> {
    const mitre = this.extractMitreTags(rule.tags);
    const support = checkRuleSupport(rule);
    if (!support.supported) {
      // Editing a rule that runs with its count ignored must not switch it off
      // by surprise: the edit is refused and the rule stays as it is.
      const current = await db
        .selectFrom('sigma_rules')
        .select('support_problems')
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .executeTakeFirst();
      if (ignoresCount(current?.support_problems)) throw new SigmaRuleUnsupportedError(support.problems);
    }
    const res = await db
      .updateTable('sigma_rules')
      .set({
        ...supportColumns(support),
        // A definition the engine cannot evaluate switches the rule off.
        ...(support.supported ? {} : { enabled: false, conversion_notes: unsupportedNotes(support) }),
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
      .executeTakeFirst();
    return Number(res.numUpdatedRows) > 0;
  }

  /** Count enabled sigma rules for an organization (capability limit input). */
  async countActiveRules(organizationId: string): Promise<number> {
    const row = await db
      .selectFrom('sigma_rules')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('organization_id', '=', organizationId)
      .where('enabled', '=', true)
      .executeTakeFirst();
    return Number(row?.count ?? 0);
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

    // Delete associated alert rule if requested
    if (deleteAlertRule && rule.alertRuleId) {
      await db
        .deleteFrom('alert_rules')
        .where('id', '=', rule.alertRuleId)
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
