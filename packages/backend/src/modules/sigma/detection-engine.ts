import { db } from '../../database/connection.js';
import { SigmaConditionEvaluator } from './condition-evaluator.js';
import { SigmaFieldMatcher } from './field-matcher.js';
import { parseFieldKey } from './modifiers.js';
import { isStale, planRuleUpgrade } from './rule-upgrade.js';
import type { StoredLogRecord } from '@logtide/reservoir';
import type { ParsedSigmaRule } from './types.js';

/** Matched values longer than this are cut in matched_fields. */
const MATCHED_VALUE_MAX = 2000;

/** A rule as the engine runs it. */
export type EngineRule = ParsedSigmaRule & { quiet?: boolean };

/** Told about a rule that could not be evaluated, or only in part. */
export type OnRuleError = (ruleId: string, message: string) => void;

export interface RuleErrorSummary {
  count: number;
  message: string;
}

/**
 * SigmaDetectionEngine - Orchestrate Sigma rule evaluation on log data
 *
 * Workflow:
 * 1. Load active Sigma rules from database
 * 2. Filter rules by logsource matching
 * 3. Evaluate detection logic for each rule
 * 4. Return matched rules
 */

export interface DetectionResult {
  matched: boolean;
  matchedRules: MatchedRule[];
}

export interface MatchedRule {
  sigmaRuleId: string;
  ruleTitle: string;
  ruleLevel: string;
  ruleTags?: string[];
  matchedAt: Date;
  matchedFields?: Record<string, any>; // Fields that triggered the match
  /** The rule is in its quiet period: record, but open nothing and notify nobody. */
  quiet?: boolean;
}

export interface LogEntry {
  service?: string;
  level?: string;
  message: string;
  metadata?: Record<string, any>;
  [key: string]: any;
}

export class SigmaDetectionEngine {
  /**
   * Evaluate a single log entry against all active Sigma rules
   */
  static async evaluateLog(
    logEntry: LogEntry,
    organizationId: string,
    projectId?: string
  ): Promise<DetectionResult> {
    // Step 1: Load active Sigma rules for this organization/project
    const rules = await this.loadActiveRules(organizationId, projectId);

    if (rules.length === 0) {
      return { matched: false, matchedRules: [] };
    }

    // Step 2: Flatten log entry for field matching
    const flattenedLog = this.flattenLogEntry(logEntry);

    // Step 3: Evaluate each rule
    const matchedRules: MatchedRule[] = [];

    for (const rule of rules) {
      const matched = this.matchRule(rule, logEntry, flattenedLog);
      if (matched) matchedRules.push(matched);
    }

    return {
      matched: matchedRules.length > 0,
      matchedRules,
    };
  }

  /**
   * Flatten a log entry for field matching (public wrapper, no DB).
   */
  static flatten(log: LogEntry): Record<string, any> {
    return this.flattenLogEntry(log);
  }

  /**
   * Evaluate one rule against one log. Pure, no DB. Returns null when the
   * logsource does not match, the detection does not match, or evaluation
   * throws. Errors go to onError, so that they are counted and shown.
   */
  static matchRule(
    rule: ParsedSigmaRule,
    log: LogEntry,
    flattened?: Record<string, any>,
    onError?: OnRuleError
  ): MatchedRule | null {
    try {
      if (!this.matchLogsource(rule.logsource, log)) {
        return null;
      }

      const flat = flattened ?? this.flattenLogEntry(log);
      const issues: string[] = [];
      const matched = SigmaConditionEvaluator.evaluateDetection(rule.detection, flat, false, issues);
      if (issues.length > 0) onError?.(rule.id, issues[0]);
      if (!matched) {
        return null;
      }

      return {
        sigmaRuleId: rule.id,
        ruleTitle: rule.title,
        ruleLevel: rule.level || 'medium',
        ruleTags: rule.tags,
        matchedAt: new Date(),
        matchedFields: this.extractMatchedFields(rule.detection, flat),
        ...((rule as EngineRule).quiet ? { quiet: true } : {}),
      };
    } catch (error) {
      // Count or log the error, and let callers continue with other rules
      if (onError) {
        onError(rule.id, error instanceof Error ? error.message : String(error));
      } else {
        console.error(
          '[SigmaDetectionEngine] Error evaluating rule %s (%s):',
          rule.id,
          rule.title,
          error
        );
      }
      return null;
    }
  }

  /**
   * Build the LogEntry shape the ingestion trigger queues from a stored log.
   */
  static toLogEntry(record: StoredLogRecord): LogEntry & { id: string; trace_id?: string } {
    return {
      id: record.id,
      service: record.service,
      level: record.level,
      message: record.message,
      metadata: record.metadata as Record<string, any> | undefined,
      trace_id: record.traceId,
      time: record.time,
    };
  }

  /**
   * Load active Sigma rules from database
   */
  private static async loadActiveRules(
    organizationId: string,
    projectId?: string
  ): Promise<EngineRule[]> {
    let query = db
      .selectFrom('sigma_rules')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('conversion_status', 'in', ['success', 'partial'])
      .where('enabled', '=', true);

    // Filter by project if specified
    if (projectId) {
      query = query.where((eb) =>
        eb.or([
          eb('project_id', '=', projectId),
          eb('project_id', 'is', null), // Include org-wide rules
        ])
      );
    }

    const rules = await query.execute();

    const now = Date.now();
    return rules.map((rule) => {
      // A rule the upgrade pass has not reached yet behaves as the pass will leave it.
      // Only rules with a "success" or "partial" status are loaded here.
      // One rule that cannot even be read must not stop the others from loading.
      let upgrade: ReturnType<typeof planRuleUpgrade> | null = null;
      if (isStale(rule)) {
        try {
          upgrade = planRuleUpgrade({ ...rule, conversion_status: rule.conversion_status ?? 'success' });
        } catch (error) {
          console.error('[SigmaDetectionEngine] Error checking rule %s:', rule.id, error);
        }
      }
      const quiet = upgrade
        ? upgrade.quiet
        : !!rule.quiet_until && new Date(rule.quiet_until).getTime() > now;
      return {
        id: rule.id,
        title: rule.title,
        description: rule.description || undefined,
        level: (rule.level || 'medium') as 'informational' | 'low' | 'medium' | 'high' | 'critical',
        status: (rule.status || 'stable') as 'experimental' | 'test' | 'stable' | 'deprecated' | 'unsupported',
        logsource: rule.logsource as any,
        detection: (upgrade?.detection ?? rule.detection) as any,
        tags: (rule as any).tags || undefined,
        ...(quiet ? { quiet: true } : {}),
      };
    });
  }

  /**
   * Match logsource against log entry
   */
  private static matchLogsource(
    logsource: Record<string, any>,
    logEntry: LogEntry
  ): boolean {
    // If no logsource specified, match all logs
    if (!logsource || Object.keys(logsource).length === 0) {
      return true;
    }

    // Match service field
    if (logsource.service) {
      const servicePattern = String(logsource.service).toLowerCase();
      const logService = String(logEntry.service || '').toLowerCase();

      // If log service is "unknown", skip validation (check all rules)
      if (logService !== 'unknown') {
        // Exact match or wildcard match
        if (servicePattern.includes('*')) {
          const escaped = servicePattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
          const regex = new RegExp(`^${escaped.replace(/\*/g, '.*')}$`);
          if (!regex.test(logService)) {
            return false;
          }
        } else if (logService !== servicePattern) {
          return false;
        }
      }
    }

    // Match product field (if present in log metadata)
    if (logsource.product) {
      const productPattern = String(logsource.product).toLowerCase();

      // Skip validation if product is "any" (matches all logs)
      if (productPattern !== 'any') {
        const logProduct = String(
          logEntry.metadata?.product || logEntry.product || ''
        ).toLowerCase();

        // If log product is "unknown", skip validation (check all rules)
        if (logProduct !== 'unknown') {
          if (productPattern.includes('*')) {
            const escaped = productPattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
            const regex = new RegExp(`^${escaped.replace(/\*/g, '.*')}$`);
            if (!regex.test(logProduct)) {
              return false;
            }
          } else if (logProduct !== productPattern) {
            return false;
          }
        }
      }
    }

    // Match category field (if present in log metadata)
    if (logsource.category) {
      const categoryPattern = String(logsource.category).toLowerCase();
      const logCategory = String(
        logEntry.metadata?.category || logEntry.category || logEntry.service || ''
      ).toLowerCase();

      // If log category is "unknown", skip validation (check all rules)
      if (logCategory !== 'unknown') {
        if (categoryPattern.includes('*')) {
          const escaped = categoryPattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
          const regex = new RegExp(`^${escaped.replace(/\*/g, '.*')}$`);
          if (!regex.test(logCategory)) {
            return false;
          }
        } else if (logCategory !== categoryPattern) {
          return false;
        }
      }
    }

    return true;
  }

  /**
   * Flatten log entry to support nested field access
   */
  private static flattenLogEntry(logEntry: LogEntry): Record<string, any> {
    const flattened: Record<string, any> = {};

    // Add top-level fields
    Object.entries(logEntry).forEach(([key, value]) => {
      if (typeof value !== 'object' || value === null) {
        flattened[key] = value;
      }
    });

    // Flatten metadata
    if (logEntry.metadata && typeof logEntry.metadata === 'object') {
      this.flattenObject(logEntry.metadata, 'metadata', flattened);

      // Also add metadata fields at root level for easier matching
      Object.entries(logEntry.metadata).forEach(([key, value]) => {
        if (!(key in flattened)) {
          flattened[key] = value;
        }
      });
    }

    return flattened;
  }

  /**
   * Recursively flatten nested object
   */
  private static flattenObject(
    obj: Record<string, any>,
    prefix: string,
    result: Record<string, any>
  ): void {
    Object.entries(obj).forEach(([key, value]) => {
      const newKey = `${prefix}.${key}`;

      if (value && typeof value === 'object' && !Array.isArray(value)) {
        // Recursively flatten nested objects
        this.flattenObject(value, newKey, result);
      } else {
        // Add primitive or array value
        result[newKey] = value;
      }
    });
  }

  /**
   * Batch evaluate multiple logs
   */
  static async evaluateBatch(
    logs: LogEntry[],
    organizationId: string,
    projectId?: string,
    errors?: Map<string, RuleErrorSummary>
  ): Promise<Map<number, DetectionResult>> {
    const results = new Map<number, DetectionResult>();

    // Load rules once for the entire batch
    const rules = await this.loadActiveRules(organizationId, projectId);

    if (rules.length === 0) {
      // No active rules, return empty results
      logs.forEach((_, index) => {
        results.set(index, { matched: false, matchedRules: [] });
      });
      return results;
    }

    const onError: OnRuleError | undefined =
      errors &&
      ((ruleId, message) => {
        const seen = errors.get(ruleId);
        if (seen) seen.count++;
        else errors.set(ruleId, { count: 1, message });
      });

    // Evaluate each log
    for (let i = 0; i < logs.length; i++) {
      const logEntry = logs[i];
      const flattenedLog = this.flattenLogEntry(logEntry);
      const matchedRules: MatchedRule[] = [];

      for (const rule of rules) {
        const matched = this.matchRule(rule, logEntry, flattenedLog, onError);
        if (matched) matchedRules.push(matched);
      }

      results.set(i, {
        matched: matchedRules.length > 0,
        matchedRules,
      });
    }

    return results;
  }

  /**
   * The log fields the detection looks at, with their values, whatever the
   * modifiers on them and whether the selection is one map or a list of maps.
   */
  private static extractMatchedFields(
    detection: any,
    flattenedLog: Record<string, any>
  ): Record<string, any> {
    const matchedFields: Record<string, any> = {};

    try {
      for (const [name, selection] of Object.entries(detection)) {
        if (name === 'condition' || name === 'timeframe') continue;
        for (const map of ([] as unknown[]).concat(selection)) {
          if (typeof map !== 'object' || map === null) continue;
          for (const key of Object.keys(map)) {
            const { field } = parseFieldKey(key);
            if (field === '') continue;
            const value = SigmaFieldMatcher.getNestedField(flattenedLog, field);
            if (value === undefined) continue;
            matchedFields[field] =
              typeof value === 'string' && value.length > MATCHED_VALUE_MAX
                ? value.slice(0, MATCHED_VALUE_MAX)
                : value;
          }
        }
      }
    } catch (error) {
      console.error('[SigmaDetectionEngine] Error extracting matched fields:', error);
    }

    return matchedFields;
  }
}
