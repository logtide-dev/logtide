/**
 * PII Masking Service
 *
 * Provides:
 * - CRUD for masking rules (org-level + project-level)
 * - In-memory cached rule compilation
 * - Synchronous masking of log batches (message + metadata)
 * - Three masking strategies: mask, redact, hash
 */

import crypto from 'crypto';
import { isDeepStrictEqual } from 'node:util';
import { db } from '../../database/index.js';
import { getConnection } from '../../queue/connection.js';
import type { PiiAction, PiiPatternType } from '../../database/types.js';
import type { LogInput } from '@logtide/shared';
import {
  BUILTIN_CONTENT_RULES,
  BUILTIN_FIELD_RULES,
} from './built-in-rules.js';
import isSafeRegex from 'safe-regex2';
import { redactionLabel } from './masked-text.js';
import { maskFormTextFields, maskJsonTextFields } from './json-text-fields.js';
import { notifySlowRules } from './slow-rule-notice.js';
import { mainThreadLength, readerRegexPool, RegexRun, type UserRegex } from '../../utils/regex/match-run.js';

// Span attribute keys that carry full request/response payloads. Their values
// are opaque (often a stringified JSON body) so field-name rules can't see the
// `password`/`token` keys inside. We deep-mask them: parse the JSON and run the
// rules over the parsed object. A value that is not parseable JSON (plain
// text, or a body cut at a size limit) keeps its text: field names found in
// it textually and the content rules are masked, full redaction only when
// that fails.
const BODY_ATTRIBUTE_KEYS = new Set([
  'http.request_body',
  'http.response_body',
  'http.request.body',
  'http.response.body',
  'request_body',
  'response_body',
]);

const BODY_REDACTION_LABEL = '[REDACTED]';

// ============================================================================
// Types
// ============================================================================

export interface CompiledContentRule {
  name: string;
  regex: RegExp;
  /** The same expression for a RegexRun. */
  user: UserRegex;
  /** Text every match holds. */
  needs?: string;
  action: PiiAction;
  redactLabel: string;
  maskFormatter: (match: string) => string;
}

export interface CompiledFieldRule {
  name: string;
  fieldNamesLower: Set<string>;
  action: PiiAction;
  redactLabel: string;
}

/** The fields of a rule an edit can change, as a caller was looking at them. */
export interface PiiRuleState {
  displayName: string;
  description: string | null;
  regexPattern: string | null;
  fieldNames: string[];
  action: PiiAction;
  enabled: boolean;
  priority: number;
}

/** The rule is not what the caller was looking at any more: nothing was written. */
export class PiiRuleChangedError extends Error {
  constructor(readonly current: PiiRuleState) {
    super('The rule was changed since it was opened');
    this.name = 'PiiRuleChangedError';
  }
}

/** The rules of a project at one moment. Opaque outside this service. */
export interface CompiledRuleSet {
  contentRules: CompiledContentRule[];
  fieldRules: CompiledFieldRule[];
  orgSalt: string | null;
}

const rulesVersionKey = (organizationId: string) => `pii:rules-version:${organizationId}`;

const REDIS_WAIT_MS = 500;

/** Values shorter than this are not read by the content rules. */
const MIN_TEXT = 6;

function withinRedisWait<T>(command: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Redis did not answer')), REDIS_WAIT_MS);
  });
  return Promise.race([command, late]).finally(() => clearTimeout(timer));
}

interface CacheEntry {
  version: string | null | undefined;
  ruleSet: CompiledRuleSet;
  expiresAt: number;
}

/**
 * Minimal span shape masked in place by maskSpanBatch. Structurally compatible
 * with the reservoir span record (we only touch the attribute bags).
 */
export interface SpanMaskInput {
  attributes?: Record<string, unknown>;
  resourceAttributes?: Record<string, unknown>;
  events?: Array<Record<string, unknown>>;
  links?: Array<Record<string, unknown>>;
}

export interface PiiRuleInput {
  name: string;
  displayName: string;
  description?: string;
  patternType: PiiPatternType;
  regexPattern?: string;
  fieldNames?: string[];
  action: PiiAction;
  enabled?: boolean;
  priority?: number;
  projectId?: string;
}

export interface PiiRuleUpdate {
  displayName?: string;
  description?: string;
  regexPattern?: string;
  fieldNames?: string[];
  action?: PiiAction;
  enabled?: boolean;
  priority?: number;
}

export interface PiiRuleResponse {
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  displayName: string;
  description: string | null;
  patternType: PiiPatternType;
  regexPattern: string | null;
  fieldNames: string[];
  action: PiiAction;
  enabled: boolean;
  priority: number;
  isBuiltIn: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface TestMaskingInput {
  message?: string;
  metadata?: Record<string, unknown>;
}

export interface TestMaskingResult {
  message?: string;
  metadata?: Record<string, unknown>;
  maskedFields: string[];
}

// ============================================================================
// Service
// ============================================================================

export class PiiMaskingService {
  private cache = new Map<string, CacheEntry>();
  private cacheTTL = 5 * 60 * 1000; // 5 minutes

  // -------------------------------------------------------------------------
  // CRUD
  // -------------------------------------------------------------------------

  async getRulesForOrg(
    organizationId: string,
    projectId?: string
  ): Promise<PiiRuleResponse[]> {
    // Get DB rules
    const dbRules = await db
      .selectFrom('pii_masking_rules')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where((eb) =>
        projectId
          ? eb.or([eb('project_id', 'is', null), eb('project_id', '=', projectId)])
          : eb('project_id', 'is', null)
      )
      .orderBy('priority', 'asc')
      .execute();

    const dbRuleNames = new Set(dbRules.map((r) => r.name));

    const results: PiiRuleResponse[] = dbRules.map((r) => ({
      id: r.id,
      organizationId: r.organization_id,
      projectId: r.project_id,
      name: r.name,
      displayName: r.display_name,
      description: r.description,
      patternType: r.pattern_type,
      regexPattern: r.regex_pattern,
      fieldNames: r.field_names || [],
      action: r.action,
      enabled: r.enabled,
      priority: r.priority,
      isBuiltIn: r.pattern_type === 'builtin' || r.pattern_type === 'field_name',
      createdAt: r.created_at as unknown as Date,
      updatedAt: r.updated_at as unknown as Date,
    }));

    // Add built-in content rules not overridden in DB
    for (const rule of BUILTIN_CONTENT_RULES) {
      if (!dbRuleNames.has(rule.name)) {
        results.push({
          id: `builtin:${rule.name}`,
          organizationId,
          projectId: null,
          name: rule.name,
          displayName: rule.displayName,
          description: rule.description,
          patternType: 'builtin',
          regexPattern: rule.pattern.source,
          fieldNames: [],
          action: rule.defaultAction,
          enabled: false, // built-ins are disabled by default until user enables
          priority: 50,
          isBuiltIn: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }
    }

    // Add built-in field rules not overridden
    for (const rule of BUILTIN_FIELD_RULES) {
      if (!dbRuleNames.has(rule.name)) {
        results.push({
          id: `builtin:${rule.name}`,
          organizationId,
          projectId: null,
          name: rule.name,
          displayName: rule.displayName,
          description: rule.description,
          patternType: 'field_name',
          regexPattern: null,
          fieldNames: rule.fieldNames,
          action: rule.defaultAction,
          enabled: false,
          priority: 50,
          isBuiltIn: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }
    }

    return results;
  }

  /**
   * True when a rule row is only the organization's setting for a shipped rule.
   * A row typed `builtin`, or a `field_name` row named like a shipped field
   * rule, is built in as long as it carries no field names of its own that
   * differ from the shipped list. Anything else is a custom rule.
   */
  isBuiltinRule(row: {
    patternType: string;
    name: string;
    fieldNames?: string[] | null;
  }): boolean {
    const shipped = BUILTIN_FIELD_RULES.find((r) => r.name === row.name);
    const own = row.fieldNames ?? [];
    const sameAsShipped =
      !!shipped &&
      own.length === shipped.fieldNames.length &&
      own.every((f) => shipped.fieldNames.includes(f));
    if (row.patternType === 'builtin') {
      return own.length === 0 || sameAsShipped;
    }
    if (row.patternType === 'field_name' && shipped) {
      return own.length === 0 || sameAsShipped;
    }
    return false;
  }

  /**
   * Custom rules of an organization, project-scoped ones included: every row
   * that is not a built-in setting (see isBuiltinRule).
   */
  async countCustomRules(organizationId: string): Promise<number> {
    const rows = await db
      .selectFrom('pii_masking_rules')
      .select(['name', 'pattern_type', 'field_names'])
      .where('organization_id', '=', organizationId)
      .execute();
    return rows.filter(
      (r) =>
        !this.isBuiltinRule({
          patternType: r.pattern_type,
          name: r.name,
          fieldNames: r.field_names,
        })
    ).length;
  }

  async createRule(
    organizationId: string,
    input: PiiRuleInput
  ): Promise<PiiRuleResponse> {
    // Validate regex only for custom rules (builtin patterns are already vetted)
    if (input.regexPattern && input.patternType === 'custom') {
      const validation = this.validateRegex(input.regexPattern);
      if (!validation.valid) {
        throw new Error(validation.error);
      }
    }

    if (input.projectId) {
      const project = await db
        .selectFrom('projects')
        .select('id')
        .where('id', '=', input.projectId)
        .where('organization_id', '=', organizationId)
        .executeTakeFirst();
      if (!project) {
        throw new Error('Project not found in this organization');
      }
    }

    const row = await db
      .insertInto('pii_masking_rules')
      .values({
        organization_id: organizationId,
        project_id: input.projectId || null,
        name: input.name,
        display_name: input.displayName,
        description: input.description || null,
        pattern_type: input.patternType,
        regex_pattern: input.regexPattern || null,
        field_names: input.fieldNames || [],
        action: input.action,
        enabled: input.enabled ?? true,
        priority: input.priority ?? 50,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await this.invalidateCache(organizationId);

    return {
      id: row.id,
      organizationId: row.organization_id,
      projectId: row.project_id,
      name: row.name,
      displayName: row.display_name,
      description: row.description,
      patternType: row.pattern_type,
      regexPattern: row.regex_pattern,
      fieldNames: row.field_names || [],
      action: row.action,
      enabled: row.enabled,
      priority: row.priority,
      isBuiltIn: false,
      createdAt: row.created_at as unknown as Date,
      updatedAt: row.updated_at as unknown as Date,
    };
  }

  /** What a stored rule is, to tell whether a change makes it a custom one. */
  async findRule(
    ruleId: string,
    organizationId: string
  ): Promise<{ patternType: string; name: string; fieldNames: string[] } | null> {
    const row = await db
      .selectFrom('pii_masking_rules')
      .select(['pattern_type', 'name', 'field_names'])
      .where('id', '=', ruleId)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
    return row ? { patternType: row.pattern_type, name: row.name, fieldNames: row.field_names || [] } : null;
  }

  async updateRule(
    ruleId: string,
    organizationId: string,
    input: PiiRuleUpdate,
    expected?: Partial<PiiRuleState>
  ): Promise<PiiRuleResponse> {
    // Validate regex only for custom rules (builtin patterns are already vetted)
    if (input.regexPattern) {
      const existing = await db
        .selectFrom('pii_masking_rules')
        .select(['pattern_type'])
        .where('id', '=', ruleId)
        .where('organization_id', '=', organizationId)
        .executeTakeFirst();

      if (existing?.pattern_type === 'custom') {
        const validation = this.validateRegex(input.regexPattern);
        if (!validation.valid) {
          throw new Error(validation.error);
        }
      }
    }

    const updates: Record<string, unknown> = { updated_at: new Date() };
    if (input.displayName !== undefined) updates.display_name = input.displayName;
    if (input.description !== undefined) updates.description = input.description || null;
    if (input.regexPattern !== undefined) updates.regex_pattern = input.regexPattern;
    if (input.fieldNames !== undefined) updates.field_names = input.fieldNames;
    if (input.action !== undefined) updates.action = input.action;
    if (input.enabled !== undefined) updates.enabled = input.enabled;
    if (input.priority !== undefined) updates.priority = input.priority;

    const row = await db.transaction().execute(async (trx) => {
      if (expected) {
        const stored = await trx
          .selectFrom('pii_masking_rules')
          .selectAll()
          .where('id', '=', ruleId)
          .where('organization_id', '=', organizationId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const current: PiiRuleState = {
          displayName: stored.display_name,
          description: stored.description,
          regexPattern: stored.regex_pattern,
          fieldNames: stored.field_names || [],
          action: stored.action,
          enabled: stored.enabled,
          priority: stored.priority,
        };
        const stale = (Object.keys(current) as (keyof PiiRuleState)[]).some(
          (key) => expected[key] !== undefined && !isDeepStrictEqual(expected[key], current[key])
        );
        if (stale) throw new PiiRuleChangedError(current);
      }
      return trx
        .updateTable('pii_masking_rules')
        .set(updates)
        .where('id', '=', ruleId)
        .where('organization_id', '=', organizationId)
        .returningAll()
        .executeTakeFirstOrThrow();
    });

    await this.invalidateCache(organizationId);

    return {
      id: row.id,
      organizationId: row.organization_id,
      projectId: row.project_id,
      name: row.name,
      displayName: row.display_name,
      description: row.description,
      patternType: row.pattern_type,
      regexPattern: row.regex_pattern,
      fieldNames: row.field_names || [],
      action: row.action,
      enabled: row.enabled,
      priority: row.priority,
      isBuiltIn: false,
      createdAt: row.created_at as unknown as Date,
      updatedAt: row.updated_at as unknown as Date,
    };
  }

  async deleteRule(ruleId: string, organizationId: string): Promise<void> {
    const existing = await db
      .selectFrom('pii_masking_rules')
      .select(['id', 'pattern_type'])
      .where('id', '=', ruleId)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    if (!existing) {
      throw new Error('Rule not found');
    }

    await db
      .deleteFrom('pii_masking_rules')
      .where('id', '=', ruleId)
      .where('organization_id', '=', organizationId)
      .execute();

    await this.invalidateCache(organizationId);
  }

  // -------------------------------------------------------------------------
  // Masking Engine (hot path)
  // -------------------------------------------------------------------------

  /**
   * Mask a batch of logs in place.
   * Returns the indices of records whose masking FAILED. Callers must treat
   * those records as unmasked and must not persist them (fail-closed).
   * Throws when the rules cannot be read: nothing is masked then, and the
   * batch can be sent again once they can.
   *
   * Pass the rule set when something else is masked with it later (the fields
   * a pipeline extracted), so that a rule changed in between cannot make the
   * two differ. By default the current rules are used.
   *
   * A rule that cannot finish on a value hides the whole value. Throws
   * RegexBusyError when there was no thread to run a rule on: the batch can be
   * sent again then, and must not be stored as it is.
   */
  async maskLogBatch(
    logs: LogInput[],
    organizationId: string,
    projectId: string,
    rules?: CompiledRuleSet,
    run: RegexRun = this.startRun(organizationId)
  ): Promise<number[]> {
    const ruleSet = rules ?? (await this.getCompiledRules(organizationId, projectId));

    // Fast path: no enabled rules
    if (ruleSet.contentRules.length === 0 && ruleSet.fieldRules.length === 0) {
      return [];
    }

    await this.askAhead(logs.map(({ message, metadata }) => [message, metadata]), ruleSet, run);
    return run.each([...logs.keys()], (i) => {
      const log = logs[i];
      // Mask message with content rules
      if (log.message) {
        const message = log.message;
        const masked = this.maskText(message, ruleSet, run);
        if (masked !== message) {
          run.onUndo(() => (log.message = message));
          log.message = masked;
        }
      }
      // Mask metadata recursively (field name rules + content rules)
      if (log.metadata && typeof log.metadata === 'object') {
        this.maskObject(log.metadata as Record<string, unknown>, ruleSet, run, '', false);
      }
    });
  }

  /**
   * Mask a batch of spans in place (attributes, resource attributes, and the
   * attributes on each event/link). Mirrors maskLogBatch: returns the indices
   * of spans whose masking FAILED so the caller can drop them (fail-closed).
   * Throws when the rules cannot be read, and like maskLogBatch when there was
   * no thread to run a rule on.
   */
  async maskSpanBatch(
    spans: SpanMaskInput[],
    organizationId: string,
    projectId: string
  ): Promise<number[]> {
    const ruleSet = await this.getCompiledRules(organizationId, projectId);

    // Fast path: no enabled rules
    if (ruleSet.contentRules.length === 0 && ruleSet.fieldRules.length === 0) {
      return [];
    }

    const run = this.startRun(organizationId);
    await this.askAhead(
      spans.map((s) => [s.attributes, s.resourceAttributes, [...(s.events ?? []), ...(s.links ?? [])].map((entry) => entry?.attributes)]),
      ruleSet,
      run
    );
    return run.each([...spans.keys()], (i) => {
      const span = spans[i];
      if (span.attributes && typeof span.attributes === 'object') {
        this.maskSpanAttributes(span.attributes, ruleSet, run);
      }
      if (span.resourceAttributes && typeof span.resourceAttributes === 'object') {
        this.maskSpanAttributes(span.resourceAttributes, ruleSet, run);
      }
      for (const entry of [...(span.events ?? []), ...(span.links ?? [])]) {
        const attrs = entry && typeof entry === 'object' ? entry.attributes : undefined;
        if (attrs && typeof attrs === 'object') {
          this.maskSpanAttributes(attrs as Record<string, unknown>, ruleSet, run);
        }
      }
    });
  }

  /**
   * Mask a flat span-attributes object in place. Runs the standard field-name +
   * content rules, but first deep-masks any value that is a stringified JSON
   * object/array (so credentials/tokens nested inside request/response bodies
   * are caught). A known body attribute that is not parseable keeps its text,
   * masked by maskBodyText.
   */
  private maskSpanAttributes(attrs: Record<string, unknown>, ruleSet: CompiledRuleSet, run: RegexRun): void {
    for (const key of Object.keys(attrs)) {
      const value = attrs[key];
      if (typeof value !== 'string') continue;

      const deep = this.maskJsonStringValue(value, ruleSet, run);
      if (deep.handled) {
        write(attrs, key, deep.value, run);
      } else if (BODY_ATTRIBUTE_KEYS.has(key.toLowerCase())) {
        // A body attribute that isn't parseable JSON (plain text, or JSON cut
        // at a size limit) keeps its text masked; redacted whole only when
        // masking it fails.
        try {
          write(attrs, key, this.maskBodyText(value, ruleSet, run), run);
        } catch {
          write(attrs, key, BODY_REDACTION_LABEL, run);
        }
      }
      // Other plain strings are left for the content rules in maskObject below.
    }

    // Field-name redaction + content masking over the whole attributes object.
    this.maskObject(attrs, ruleSet, run, '', false);
  }

  /**
   * Masks a body that is not parseable JSON: the field-name rules over the
   * `"field": value` pairs found in the text (a truncated JSON body still
   * carries them) and over `field=value` pairs (form-encoded bodies), then
   * the content rules over the whole string.
   */
  private maskBodyText(value: string, ruleSet: CompiledRuleSet, run: RegexRun): string {
    const fieldsMasked = ruleSet.fieldRules.length === 0 ? value : maskJsonTextFields(value, (keyLower) => {
      const rule = ruleSet.fieldRules.find((r) => r.fieldNamesLower.has(keyLower));
      if (!rule) return null;
      // Same as maskObject: strings go through the action, other values
      // become the label, a null stays.
      return (field) => {
        if (field.kind === 'string') {
          return JSON.stringify(this.applyAction(field.text, rule.action, rule.redactLabel, () => rule.redactLabel, ruleSet.orgSalt));
        }
        return field.text === 'null' ? null : JSON.stringify(rule.redactLabel);
      };
    });
    const formMasked = ruleSet.fieldRules.length === 0 ? fieldsMasked : maskFormTextFields(fieldsMasked, (keyLower, raw) => {
      const rule = ruleSet.fieldRules.find((r) => r.fieldNamesLower.has(keyLower));
      if (!rule || raw === '') return null;
      return this.applyAction(raw, rule.action, rule.redactLabel, () => rule.redactLabel, ruleSet.orgSalt);
    });
    return this.maskText(formMasked, ruleSet, run);
  }

  /**
   * If `value` is a stringified JSON object/array, parse it, mask the parsed
   * structure (field-name + content rules), and return the re-stringified
   * result. Returns handled=false for non-JSON strings.
   */
  private maskJsonStringValue(
    value: string,
    ruleSet: CompiledRuleSet,
    run: RegexRun
  ): { handled: boolean; value: string } {
    const trimmed = value.trim();
    if (trimmed.length < 2 || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
      return { handled: false, value };
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        this.maskObject(parsed as Record<string, unknown>, ruleSet, run, '', false);
        return { handled: true, value: JSON.stringify(parsed) };
      }
    } catch {
      // not valid JSON
    }
    return { handled: false, value };
  }

  /** The current rules of a project, to use for a whole batch. Throws when they cannot be read. */
  async getRuleSet(organizationId: string, projectId: string): Promise<CompiledRuleSet> {
    return this.getCompiledRules(organizationId, projectId);
  }

  hasRules(ruleSet: CompiledRuleSet): boolean {
    return ruleSet.contentRules.length > 0 || ruleSet.fieldRules.length > 0;
  }

  /**
   * Has the threads read, in one trip for the whole batch, the values that are
   * theirs to read. What they turn out to need more is found value by value.
   */
  private async askAhead(values: unknown[], ruleSet: CompiledRuleSet, run: RegexRun): Promise<void> {
    const shortest = Math.min(...ruleSet.contentRules.map((rule) => rule.user.mainUpTo));
    let asked = false;
    const visit = (value: unknown): void => {
      if (typeof value === 'string') {
        if (value.length <= shortest || value.length < MIN_TEXT) return;
        for (const { user, needs } of ruleSet.contentRules) {
          if (value.length <= user.mainUpTo || (needs !== undefined && !value.includes(needs))) continue;
          run.want(user, value);
          asked = true;
        }
      } else if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) {
          // Hidden for its name, whatever it holds.
          const lower = key.toLowerCase();
          if (!ruleSet.fieldRules.some((rule) => rule.fieldNamesLower.has(lower))) visit(item);
        }
      }
    };
    values.forEach(visit);
    if (asked) await run.resolve();
  }

  /** The matches of the rules for one batch. `forReader`: somebody waits for a page, nothing is being ingested. */
  startRun(organizationId: string, { forReader = false } = {}): RegexRun {
    return new RegexRun(organizationId, {
      ...(forReader ? { pool: readerRegexPool } : {}),
      onSlow: (slow) => notifySlowRules(organizationId, 'masking', slow),
    });
  }

  /**
   * Masks a set of fields like the metadata of a log and returns a new copy.
   * Throws when masking fails: the fields must not be stored then. Throws
   * MatchesNeededError when `run` has to `resolve` first.
   */
  applyRules(ruleSet: CompiledRuleSet, fields: Record<string, unknown>, run: RegexRun): Record<string, unknown> {
    const copy = structuredClone(fields);
    this.maskObject(copy, ruleSet, run, '', false);
    run.need();
    return copy;
  }

  /**
   * The parts of `text` that masking leaves as they are, as [start, end) in
   * `text`. Null when `masked` is not what the content rules make of it (a
   * rule on the name replaced it whole, for instance). Throws
   * MatchesNeededError like applyRules.
   */
  untouchedRanges(ruleSet: CompiledRuleSet, text: string, masked: string, run: RegexRun): Array<[number, number]> | null {
    // `at` is the position in the text after the rules applied so far.
    let kept = [{ at: 0, start: 0, length: text.length }];
    const result = this.maskText(text, ruleSet, run, (edits) => {
      const next: typeof kept = [];
      let e = 0;
      let shift = 0;
      for (const part of kept) {
        const end = part.at + part.length;
        let from = part.at;
        while (e < edits.length && edits[e].at < end) {
          const { at, length, newLength } = edits[e];
          if (at > from) next.push({ at: from + shift, start: part.start + from - part.at, length: at - from });
          from = Math.max(from, at + length);
          // The edit can go on into the next part: it is needed there again.
          if (at + length > end) break;
          shift += newLength - length;
          e++;
        }
        if (from < end) next.push({ at: from + shift, start: part.start + from - part.at, length: end - from });
      }
      kept = next;
    });
    run.need();
    return result === masked ? kept.map(({ start, length }) => [start, start + length]) : null;
  }

  /** The token the hash action writes for a value, null when no rule uses that action. */
  hashWith(ruleSet: CompiledRuleSet, value: string): string | null {
    const { contentRules, fieldRules, orgSalt } = ruleSet;
    if (![...contentRules, ...fieldRules].some((rule) => rule.action === 'hash')) return null;
    return this.applyAction(value, 'hash', BODY_REDACTION_LABEL, () => BODY_REDACTION_LABEL, orgSalt);
  }

  /** `hasRules` with the current rules. */
  async hasActiveRules(organizationId: string, projectId: string): Promise<boolean> {
    return this.hasRules(await this.getCompiledRules(organizationId, projectId));
  }

  /** `applyRules` with the current rules. */
  async maskFields(
    fields: Record<string, unknown>,
    organizationId: string,
    projectId: string
  ): Promise<Record<string, unknown>> {
    const ruleSet = await this.getCompiledRules(organizationId, projectId);
    const run = this.startRun(organizationId);
    return run.one(() => this.applyRules(ruleSet, fields, run));
  }

  /** `hashWith` with the current rules. */
  async hashToken(value: string, organizationId: string, projectId: string): Promise<string | null> {
    return this.hashWith(await this.getCompiledRules(organizationId, projectId), value);
  }

  /**
   * Test masking on sample data (for the UI test panel).
   */
  async testMasking(
    organizationId: string,
    projectId: string | undefined,
    input: TestMaskingInput
  ): Promise<TestMaskingResult> {
    const ruleSet = await this.getCompiledRules(organizationId, projectId || null);
    const run = this.startRun(organizationId, { forReader: true });
    return run.one(() => this.maskSample(input, ruleSet, run));
  }

  private maskSample(input: TestMaskingInput, ruleSet: CompiledRuleSet, run: RegexRun): TestMaskingResult {
    const maskedFields: string[] = [];

    let maskedMessage = input.message;
    if (maskedMessage) {
      const result = this.maskText(maskedMessage, ruleSet, run);
      if (result !== maskedMessage) {
        maskedFields.push('message');
      }
      maskedMessage = result;
    }

    let maskedMetadata: Record<string, unknown> | undefined = input.metadata;
    if (maskedMetadata && typeof maskedMetadata === 'object') {
      const cloned: Record<string, unknown> = JSON.parse(JSON.stringify(maskedMetadata));
      const changedKeys = this.maskObject(cloned, ruleSet, run);
      maskedFields.push(...changedKeys);
      maskedMetadata = cloned;
    }

    return {
      message: maskedMessage,
      metadata: maskedMetadata,
      maskedFields,
    };
  }

  // -------------------------------------------------------------------------
  // Rule compilation & caching
  // -------------------------------------------------------------------------

  private async getCompiledRules(
    organizationId: string,
    projectId: string | null
  ): Promise<CompiledRuleSet> {
    const cacheKey = `${organizationId}:${projectId || ''}`;
    // Read before the rules: a change saved in between is seen the next time.
    const version = await this.rulesVersion(organizationId);
    const cached = this.cache.get(cacheKey);
    // Without an answer from Redis the cache holds until it expires.
    if (cached && Date.now() < cached.expiresAt && (version === undefined || version === cached.version)) {
      return cached.ruleSet;
    }

    const ruleSet = await this.compileRules(organizationId, projectId);

    this.cache.set(cacheKey, {
      ruleSet,
      version,
      expiresAt: Date.now() + this.cacheTTL,
    });

    return ruleSet;
  }

  private async compileRules(
    organizationId: string,
    projectId: string | null
  ): Promise<CompiledRuleSet> {
    // Load DB rules (org-wide + project-specific)
    const dbRules = await db
      .selectFrom('pii_masking_rules')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('enabled', '=', true)
      .where((eb) =>
        projectId
          ? eb.or([eb('project_id', 'is', null), eb('project_id', '=', projectId)])
          : eb('project_id', 'is', null)
      )
      .orderBy('priority', 'asc')
      .execute();

    // Build name -> rule map (project rules override org rules with same name)
    const ruleMap = new Map<string, (typeof dbRules)[number]>();
    // First add org-wide rules
    for (const r of dbRules) {
      if (r.project_id === null) {
        ruleMap.set(r.name, r);
      }
    }
    // Then project rules override
    for (const r of dbRules) {
      if (r.project_id !== null) {
        ruleMap.set(r.name, r);
      }
    }

    const contentRules: CompiledContentRule[] = [];
    const fieldRules: CompiledFieldRule[] = [];

    // Compile built-in content rules that are enabled
    for (const builtin of BUILTIN_CONTENT_RULES) {
      const dbRule = ruleMap.get(builtin.name);
      if (!dbRule) continue; // not enabled

      if (!dbRule.enabled) continue;

      contentRules.push({
        name: builtin.name,
        regex: new RegExp(builtin.pattern.source, builtin.pattern.flags),
        user: userRegex(builtin.name, builtin.pattern.source, builtin.pattern.flags, builtin.mainUpTo),
        needs: builtin.needs,
        action: dbRule.action || builtin.defaultAction,
        redactLabel: builtin.redactLabel,
        maskFormatter: builtin.maskFormatter,
      });
    }

    // Compile built-in field rules that are enabled
    for (const builtin of BUILTIN_FIELD_RULES) {
      const dbRule = ruleMap.get(builtin.name);
      if (!dbRule) continue;

      if (!dbRule.enabled) continue;

      const fieldNames = dbRule.field_names?.length > 0
        ? dbRule.field_names
        : builtin.fieldNames;

      fieldRules.push({
        name: builtin.name,
        fieldNamesLower: new Set(fieldNames.map((f) => f.toLowerCase())),
        action: dbRule.action || builtin.defaultAction,
        redactLabel: builtin.redactLabel,
      });
    }

    // Compile custom content rules
    for (const [name, dbRule] of ruleMap) {
      if (dbRule.pattern_type !== 'custom') continue;
      if (!dbRule.regex_pattern) continue;

      try {
        const regex = new RegExp(dbRule.regex_pattern, 'gi'); // lgtm[js/regex-injection] - run by RegexRun, on a thread unless its cost is bounded
        contentRules.push({
          name,
          regex,
          user: userRegex(name, dbRule.regex_pattern, 'gi'),
          action: dbRule.action,
          redactLabel: redactionLabel(name),
          maskFormatter: () => redactionLabel(name),
        });
      } catch {
        console.warn(`[PiiMasking] Invalid regex for custom rule "${name}", skipping`);
      }
    }

    // Compile custom field-name rules
    for (const [name, dbRule] of ruleMap) {
      if (dbRule.pattern_type !== 'field_name') continue;
      // Skip built-in field rules (already handled above)
      if (BUILTIN_FIELD_RULES.some((b) => b.name === name)) continue;
      if (!dbRule.field_names || dbRule.field_names.length === 0) continue;

      fieldRules.push({
        name,
        fieldNamesLower: new Set(dbRule.field_names.map((f) => f.toLowerCase())),
        action: dbRule.action,
        redactLabel: redactionLabel(name),
      });
    }

    // Load org salt for hash action
    let orgSalt: string | null = null;
    const needsHash =
      contentRules.some((r) => r.action === 'hash') ||
      fieldRules.some((r) => r.action === 'hash');

    if (needsHash) {
      orgSalt = await this.getOrCreateSalt(organizationId);
    }

    return { contentRules, fieldRules, orgSalt };
  }

  private async getOrCreateSalt(organizationId: string): Promise<string> {
    const existing = await db
      .selectFrom('organization_pii_salts')
      .select(['salt'])
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    if (existing) return existing.salt;

    const salt = crypto.randomBytes(32).toString('hex');
    try {
      await db
        .insertInto('organization_pii_salts')
        .values({ organization_id: organizationId, salt })
        .execute();
      return salt;
    } catch (err: any) {
      if (err?.code !== '23505') throw err;
      // Unique-constraint collision: another worker inserted first. Re-read
      // and return the winning salt. Never fall back to the local (unpersisted)
      // salt, that would silently diverge from what's stored in the DB.
      const retry = await db
        .selectFrom('organization_pii_salts')
        .select(['salt'])
        .where('organization_id', '=', organizationId)
        .executeTakeFirst();
      if (!retry) {
        throw new Error(
          `Failed to obtain PII salt for organization ${organizationId}: insert conflicted but re-read found no row`
        );
      }
      return retry.salt;
    }
  }

  // -------------------------------------------------------------------------
  // Masking helpers
  // -------------------------------------------------------------------------

  /**
   * When `run` lacks some matches the text comes back as it is so far, and the
   * work has to be done again.
   *
   * `onEdits` gets, after each rule, what it replaced: positions refer to the text it read.
   */
  private maskText(
    text: string,
    ruleSet: CompiledRuleSet,
    run: RegexRun,
    onEdits?: (edits: Edit[]) => void
  ): string {
    // Early exit only for strings too short to contain any supported PII. Do NOT
    // skip pure-alphanumeric strings: credit card numbers, account numbers, phone
    // numbers and similar are all-digit and must still run through the rules.
    if (text.length < MIN_TEXT) {
      return text;
    }

    let result = text;
    // Every value of every log passes here: on a short one the clock is read for all the rules at once.
    const isShort = text.length < 500;
    let late = isShort && run.isLate(text.length * ruleSet.contentRules.length);
    for (const rule of ruleSet.contentRules) {
      if (rule.needs !== undefined && !result.includes(rule.needs)) continue;
      if (!isShort) late = run.isLate(result.length);
      if (late || result.length > rule.user.mainUpTo) {
        const edits: Edit[] = [];
        const places = run.matches(rule.user, result);
        if (places === 'missing') {
          // Most rules change nothing: the next ones are likely to read this same text.
          for (const next of ruleSet.contentRules.slice(ruleSet.contentRules.indexOf(rule) + 1)) {
            if (next.needs === undefined || result.includes(next.needs)) run.want(next.user, result);
          }
          return result;
        }
        if (places === 'slow') {
          // Nobody knows what the rule would have found: the value is hidden whole.
          const label = redactionLabel(rule.name);
          onEdits?.([{ at: 0, length: result.length, newLength: label.length }]);
          return label;
        }
        let written = '';
        let last = 0;
        for (let i = 0; i < places.length; i += 2) {
          const [at, length] = [places[i] as number, places[i + 1] as number];
          const value = this.applyAction(result.slice(at, at + length), rule.action, rule.redactLabel, rule.maskFormatter, ruleSet.orgSalt);
          written += result.slice(last, at) + value;
          last = at + length;
          edits.push({ at, length, newLength: value.length });
        }
        if (edits.length > 0) result = written + result.slice(last);
        if (onEdits && edits.length > 0) onEdits(edits);
        continue;
      }
      // Reuse compiled regex - just reset lastIndex for global regexes
      rule.regex.lastIndex = 0;
      if (!onEdits) {
        result = result.replace(rule.regex, (match) =>
          this.applyAction(match, rule.action, rule.redactLabel, rule.maskFormatter, ruleSet.orgSalt)
        );
        continue;
      }
      const edits: Edit[] = [];
      result = result.replace(rule.regex, (match: string, ...args: unknown[]) => {
        const written = this.applyAction(match, rule.action, rule.redactLabel, rule.maskFormatter, ruleSet.orgSalt);
        // The capture groups come first, the position is the first number.
        const at = args.find((arg) => typeof arg === 'number') as number;
        edits.push({ at, length: match.length, newLength: written.length });
        return written;
      });
      if (edits.length > 0) onEdits(edits);
    }
    return result;
  }

  /**
   * Recursively mask object values.
   * @param trackPaths When true, builds and returns an array of masked key paths (for test UI).
   *                   When false (ingestion hot path), skips all path/array allocations.
   */
  private maskObject(
    obj: Record<string, unknown>,
    ruleSet: CompiledRuleSet,
    run: RegexRun,
    prefix = '',
    trackPaths = true
  ): string[] {
    const maskedKeys: string[] | null = trackPaths ? [] : null;
    const keys = Object.keys(obj);

    for (let k = 0; k < keys.length; k++) {
      const key = keys[k];
      const value = obj[key];

      // Check field name rules
      const keyLower = key.toLowerCase();
      let fieldMasked = false;
      for (const rule of ruleSet.fieldRules) {
        if (rule.fieldNamesLower.has(keyLower) && value !== null && value !== undefined) {
          if (typeof value === 'string') {
            write(obj, key, this.applyAction(value, rule.action, rule.redactLabel, () => rule.redactLabel, ruleSet.orgSalt), run);
          } else {
            write(obj, key, rule.redactLabel, run);
          }
          if (maskedKeys) maskedKeys.push(prefix ? `${prefix}.${key}` : key);
          fieldMasked = true;
          break;
        }
      }

      if (fieldMasked) continue;

      // Recurse into nested objects
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const nested = this.maskObject(
          value as Record<string, unknown>,
          ruleSet,
          run,
          trackPaths ? (prefix ? `${prefix}.${key}` : key) : '',
          trackPaths
        );
        if (maskedKeys) maskedKeys.push(...nested);
        continue;
      }

      // Apply content regex rules to string values
      if (typeof value === 'string') {
        const masked = this.maskText(value, ruleSet, run);
        if (masked !== value) {
          write(obj, key, masked, run);
          if (maskedKeys) maskedKeys.push(prefix ? `${prefix}.${key}` : key);
        }
      }

      // Handle arrays
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          const item = value[i];
          if (typeof item === 'string') {
            const masked = this.maskText(item, ruleSet, run);
            if (masked !== item) {
              write(value, i, masked, run);
              if (maskedKeys) maskedKeys.push(`${prefix ? `${prefix}.${key}` : key}[${i}]`);
            }
          } else if (item && typeof item === 'object') {
            const nested = this.maskObject(
              item as Record<string, unknown>,
              ruleSet,
              run,
              trackPaths ? `${prefix ? `${prefix}.${key}` : key}[${i}]` : '',
              trackPaths
            );
            if (maskedKeys) maskedKeys.push(...nested);
          }
        }
      }
    }

    return maskedKeys || [];
  }

  private applyAction(
    value: string,
    action: PiiAction,
    redactLabel: string,
    maskFormatter: (match: string) => string,
    orgSalt: string | null
  ): string {
    switch (action) {
      case 'redact':
        return redactLabel;
      case 'mask':
        return maskFormatter(value);
      case 'hash': {
        const salt = orgSalt || 'default';
        const hash = crypto
          .createHash('sha256')
          .update(salt + value)
          .digest('hex')
          .slice(0, 16);
        return `[HASH:${hash}]`;
      }
      default:
        return redactLabel;
    }
  }

  // -------------------------------------------------------------------------
  // Regex validation (ReDoS protection)
  // -------------------------------------------------------------------------

  validateRegex(pattern: string): { valid: true } | { valid: false; error: string } {
    if (pattern.length > 500) {
      return { valid: false, error: 'Pattern too long (max 500 characters)' };
    }

    if (/\(\?[=!<]/.test(pattern)) {
      return { valid: false, error: 'Lookahead/lookbehind assertions are not allowed' };
    }

    const quantifierMatch = pattern.match(/\{(\d+)(?:,(\d*))?\}/g);
    if (quantifierMatch) {
      for (const q of quantifierMatch) {
        const nums = q.match(/\{(\d+)(?:,(\d*))?\}/);
        if (nums) {
          const min = parseInt(nums[1], 10);
          // {n,} (unbounded upper) is safe - equivalent to + with a minimum
          const hasComma = nums[2] !== undefined;
          const max = hasComma ? (nums[2] === '' ? min : parseInt(nums[2], 10)) : min;
          if (min > 100 || max > 100) {
            return { valid: false, error: 'Quantifier range too large (max 100)' };
          }
        }
      }
    }

    if (!isSafeRegex(pattern)) {
      return { valid: false, error: 'Regex pattern is vulnerable to ReDoS attacks' };
    }

    try {
      new RegExp(pattern, 'gi'); // lgtm[js/regex-injection] - pattern is validated by isSafeRegex above
      return { valid: true };
    } catch {
      return { valid: false, error: 'Invalid regex syntax' };
    }
  }

  // -------------------------------------------------------------------------
  // Cache management
  // -------------------------------------------------------------------------

  /**
   * Drops the compiled rules of an organization here, and tells the other
   * processes through Redis. If Redis cannot be told, theirs expire.
   */
  async invalidateCache(organizationId: string): Promise<void> {
    // Invalidate all entries for this org (any projectId)
    for (const key of this.cache.keys()) {
      if (key.startsWith(`${organizationId}:`)) {
        this.cache.delete(key);
      }
    }
    try {
      const redis = getConnection();
      // Sent even while reconnecting: it goes out once Redis is back.
      if (redis) await withinRedisWait(redis.incr(rulesVersionKey(organizationId)));
    } catch (err) {
      console.warn('[PiiMasking] Could not tell other processes about changed rules:', err instanceof Error ? err.message : err);
    }
  }

  /** The number of changes to an organization's rules, undefined when Redis cannot say. */
  private async rulesVersion(organizationId: string): Promise<string | null | undefined> {
    try {
      const redis = getConnection();
      // Never wait for a reconnection: this is on the ingestion path.
      if (!redis || redis.status !== 'ready') return undefined;
      return await withinRedisWait(redis.get(rulesVersionKey(organizationId)));
    } catch {
      return undefined;
    }
  }
}

function userRegex(name: string, source: string, flags: string, mainUpTo = mainThreadLength(source, flags)): UserRegex {
  return { name, source, flags, find: 'places', mainUpTo };
}

/** What a rule replaced in the text it read. */
interface Edit {
  at: number;
  length: number;
  newLength: number;
}

/** Changes a value in place, so that the run can take it back. */
function write(target: Record<string, unknown> | unknown[], key: string | number, value: unknown, run: RegexRun): void {
  const holder = target as Record<string | number, unknown>;
  const old = holder[key];
  run.onUndo(() => (holder[key] = old));
  holder[key] = value;
}

export const piiMaskingService = new PiiMaskingService();
