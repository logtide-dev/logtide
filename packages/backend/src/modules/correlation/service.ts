/**
 * Correlation Service
 *
 * Handles identifier extraction, storage, and correlation queries
 * for the Event Correlation feature.
 */

import { db } from '../../database/index.js';
import { reservoir } from '../../database/reservoir.js';
import type { LogInput } from '@logtide/shared';
import { patternRegistry, startIdentifierRun, type PatternDefinition } from './pattern-registry.js';
import type { RegexRun } from '../../utils/regex/match-run.js';
import { MaskedText, containsMaskingLabel } from '../pii-masking/masked-text.js';

export interface IdentifierMatch {
  type: string;
  value: string;
  sourceField: string;
}

export interface CorrelatedLog {
  id: string;
  time: Date;
  service: string;
  level: string;
  message: string;
  metadata: Record<string, unknown> | null;
  traceId: string | null;
  projectId: string | null;
}

export interface CorrelationResult {
  identifier: {
    type: string;
    value: string;
  };
  logs: CorrelatedLog[];
  total: number;
  timeWindow: {
    from: Date;
    to: Date;
  };
}

/**
 * The text of a log for filterMaskedIdentifiers: the message and every value
 * of the metadata as they are. Not JSON, which would escape some values.
 */
export function identifierText(log: { message: string; metadata?: Record<string, unknown> | null }): string {
  const parts: string[] = [log.message];
  const add = (value: unknown): void => {
    if (value === null || value === undefined) return;
    if (typeof value === 'object') Object.values(value).forEach(add);
    else parts.push(String(value));
  };
  add(log.metadata);
  return parts.join('\n');
}

export class CorrelationService {
  /**
   * Extract identifiers from a single log entry (async - uses org patterns)
   * Called during ingestion
   */
  async extractIdentifiersAsync(
    log: LogInput,
    organizationId: string,
    projectId?: string,
    run: RegexRun = startIdentifierRun(organizationId)
  ): Promise<IdentifierMatch[]> {
    const patterns = await patternRegistry.getPatternsForOrg(organizationId);
    // Exclude org/project IDs from extraction - they appear in every log and are useless for correlation
    const excludeValues = new Set([organizationId.toLowerCase()]);
    if (projectId) {
      excludeValues.add(projectId.toLowerCase());
    }
    if (!patterns.some((pattern) => pattern.user)) return this.extractIdentifiersWithPatterns(log, patterns, excludeValues);
    return run.one(() => this.extractIdentifiersWithPatterns(log, patterns, excludeValues, run));
  }

  /**
   * Finds what the custom patterns match in a whole batch, for the threads that
   * some of them run on: one trip for all the logs instead of one for each.
   */
  async prepareIdentifiers(logs: LogInput[], organizationId: string, run: RegexRun): Promise<void> {
    const custom = (await patternRegistry.getPatternsForOrg(organizationId)).flatMap(({ user }) => user ?? []);
    if (custom.length === 0) return;
    const visit = (value: unknown): void => {
      if (typeof value === 'string') for (const user of custom) run.want(user, value);
      else if (value && typeof value === 'object' && !Array.isArray(value)) Object.values(value).forEach(visit);
    };
    for (const log of logs) {
      visit(log.message);
      visit(log.metadata);
    }
    await run.resolve();
  }

  /**
   * Extract identifiers from a single log entry (sync - uses default patterns)
   * Fallback for when organizationId is not available
   */
  extractIdentifiers(log: LogInput, excludeValues?: Set<string>): IdentifierMatch[] {
    const patterns = patternRegistry.getDefaultPatterns();
    return this.extractIdentifiersWithPatterns(log, patterns, excludeValues);
  }

  /**
   * Extract identifiers using provided patterns
   * @param excludeValues - Set of lowercase values to exclude (e.g., org_id, project_id)
   */
  private extractIdentifiersWithPatterns(
    log: LogInput,
    patterns: PatternDefinition[],
    excludeValues?: Set<string>,
    run?: RegexRun
  ): IdentifierMatch[] {
    const matches: IdentifierMatch[] = [];
    const seen = new Set<string>();

    // Helper to add unique matches (excludes org/project IDs)
    const addMatch = (match: IdentifierMatch) => {
      const valueLower = match.value.toLowerCase();
      // Skip excluded values (org_id, project_id)
      if (excludeValues?.has(valueLower)) {
        return;
      }
      const key = `${match.type}:${valueLower}`;
      if (!seen.has(key)) {
        matches.push(match);
        seen.add(key);
      }
    };

    // Extract from message
    const messageMatches = patternRegistry.extractWithPatterns(log.message, patterns, run);
    for (const m of messageMatches) {
      addMatch({
        type: m.type,
        value: m.value,
        sourceField: 'message',
      });
    }

    // Extract from metadata (nested fields)
    if (log.metadata) {
      const metadataMatches = this.extractFromMetadata(log.metadata, 'metadata', patterns, run);
      for (const m of metadataMatches) {
        addMatch(m);
      }
    }

    return matches;
  }

  /**
   * Extract identifiers from metadata object (recursive)
   */
  private extractFromMetadata(
    obj: Record<string, unknown>,
    prefix = 'metadata',
    patterns: PatternDefinition[],
    run?: RegexRun
  ): IdentifierMatch[] {
    const matches: IdentifierMatch[] = [];

    for (const [key, value] of Object.entries(obj)) {
      const fieldPath = `${prefix}.${key}`;

      if (typeof value === 'string') {
        // Check if field name suggests identifier type
        const fieldMatch = patternRegistry.matchFieldName(key, value, patterns);
        if (fieldMatch) {
          matches.push({
            type: fieldMatch.type,
            value: fieldMatch.value,
            sourceField: fieldPath,
          });
          continue;
        }

        // Pattern matching on value text
        const valueMatches = patternRegistry.extractWithPatterns(value, patterns, run);
        for (const m of valueMatches) {
          matches.push({
            type: m.type,
            value: m.value,
            sourceField: fieldPath,
          });
        }
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        // Recurse into nested objects
        const nestedMatches = this.extractFromMetadata(
          value as Record<string, unknown>,
          fieldPath,
          patterns,
          run
        );
        matches.push(...nestedMatches);
      }
    }

    return matches;
  }

  /**
   * Identifiers are extracted from the log in clear; this keeps the ones that
   * can be stored. A value still in sight stays, and so does one that is found
   * again in the masked log; one replaced by its hash is
   * stored as the hash token (so logs with the same value stay linked), any
   * other is dropped. A masking label never becomes an identifier.
   *
   * @param raw identifierText of the complete log before masking
   * @param masked identifierText of the same log after masking
   * @param hashOf the hash token of a value, null when no rule hashes
   * @param idsInMasked what the same extraction finds in the masked log
   */
  async filterMaskedIdentifiers(
    ids: IdentifierMatch[],
    raw: string,
    masked: string,
    hashOf: (value: string) => Promise<string | null>,
    idsInMasked: IdentifierMatch[] = []
  ): Promise<IdentifierMatch[]> {
    const visible = new Set(idsInMasked.map((id) => `${id.type}:${id.value}`));
    const text = new MaskedText(raw, masked);
    const kept: IdentifierMatch[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (containsMaskingLabel(id.value)) continue;
      let value = id.value;
      if (!visible.has(`${id.type}:${value}`) && !text.shows(value)) {
        const token = await hashOf(value);
        if (token === null || !text.includes(token)) continue;
        value = token;
      }
      const key = `${id.type}:${value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      kept.push({ ...id, value });
    }
    return kept;
  }

  /**
   * The identifiers to store for a log, from its complete version (extracted
   * fields included) before and after masking. When nothing was masked this is
   * a plain extraction.
   */
  async extractStorableIdentifiers(
    raw: LogInput,
    masked: LogInput,
    organizationId: string,
    projectId: string,
    hashOf: (value: string) => Promise<string | null>,
    run?: RegexRun
  ): Promise<IdentifierMatch[]> {
    const ids = await this.extractIdentifiersAsync(raw, organizationId, projectId, run);
    if (ids.length === 0) return [];
    const rawText = identifierText(raw);
    const maskedText = identifierText(masked);
    const idsInMasked =
      rawText === maskedText ? [] : await this.extractIdentifiersAsync(masked, organizationId, projectId, run);
    return this.filterMaskedIdentifiers(ids, rawText, maskedText, hashOf, idsInMasked);
  }

  /**
   * Store identifiers for a batch of logs
   * Called after log insertion in IngestionService
   */
  async storeIdentifiers(
    logs: Array<{
      id: string;
      time: Date;
      projectId: string;
      organizationId: string;
    }>,
    identifiersByLog: Map<number, IdentifierMatch[]>
  ): Promise<void> {
    const rows: Array<{
      log_id: string;
      log_time: Date;
      project_id: string;
      organization_id: string;
      identifier_type: string;
      identifier_value: string;
      source_field: string;
    }> = [];

    logs.forEach((log, index) => {
      const identifiers = identifiersByLog.get(index) || [];
      for (const identifier of identifiers) {
        rows.push({
          log_id: log.id,
          log_time: log.time,
          project_id: log.projectId,
          organization_id: log.organizationId,
          identifier_type: identifier.type,
          identifier_value: identifier.value,
          source_field: identifier.sourceField,
        });
      }
    });

    if (rows.length === 0) return;

    // Batch insert
    await db.insertInto('log_identifiers').values(rows).execute();
  }

  /**
   * Find correlated logs by identifier value
   * With ±N minutes time window around a reference time
   */
  async findCorrelatedLogs(params: {
    projectId: string;
    identifierValue: string;
    referenceTime?: Date;
    timeWindowMinutes?: number;
    limit?: number;
  }): Promise<CorrelationResult> {
    const {
      projectId,
      identifierValue,
      referenceTime = new Date(),
      timeWindowMinutes = 15,
      limit = 100,
    } = params;

    // Calculate time window
    const windowMs = timeWindowMinutes * 60 * 1000;
    const from = new Date(referenceTime.getTime() - windowMs);
    const to = new Date(referenceTime.getTime() + windowMs);

    // Find log IDs with this identifier in time window
    const identifierRows = await db
      .selectFrom('log_identifiers')
      .select(['log_id', 'identifier_type'])
      .where('identifier_value', '=', identifierValue)
      .where('project_id', '=', projectId)
      .where('log_time', '>=', from)
      .where('log_time', '<=', to)
      .orderBy('log_time', 'desc')
      .limit(limit)
      .execute();

    if (identifierRows.length === 0) {
      return {
        identifier: {
          type: 'unknown',
          value: identifierValue,
        },
        logs: [],
        total: 0,
        timeWindow: { from, to },
      };
    }

    const logIds = identifierRows.map((row) => row.log_id);
    const identifierType = identifierRows[0].identifier_type;

    // The log fetch above is capped at `limit`; count all matches in the window so
    // `total` reflects the true number, not just the returned page.
    const countRow = await db
      .selectFrom('log_identifiers')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('identifier_value', '=', identifierValue)
      .where('project_id', '=', projectId)
      .where('log_time', '>=', from)
      .where('log_time', '<=', to)
      .executeTakeFirst();
    const total = Number(countRow?.count ?? 0);

    // Fetch actual logs (reservoir: works with any engine)
    const logsResult = await reservoir.getByIds({ ids: logIds, projectId });
    // Sort chronologically (getByIds returns in unspecified order)
    const sortedLogs = logsResult.sort((a: { time: Date }, b: { time: Date }) => a.time.getTime() - b.time.getTime());

    return {
      identifier: {
        type: identifierType,
        value: identifierValue,
      },
      logs: sortedLogs.map((log: { id: string; time: Date; service: string; level: string; message: string; metadata?: Record<string, unknown>; traceId?: string; projectId: string }) => ({
        id: log.id,
        time: log.time,
        service: log.service,
        level: log.level,
        message: log.message,
        metadata: log.metadata ?? null,
        traceId: log.traceId ?? null,
        projectId: log.projectId ?? null,
      })),
      total,
      timeWindow: { from, to },
    };
  }

  /**
   * Get all identifiers for a specific log
   * For displaying clickable badges in UI
   */
  async getLogIdentifiers(logId: string, projectId: string): Promise<IdentifierMatch[]> {
    const rows = await db
      .selectFrom('log_identifiers')
      .select(['identifier_type', 'identifier_value', 'source_field'])
      .where('log_id', '=', logId)
      .where('project_id', '=', projectId)
      .execute();

    return rows.map((row) => ({
      type: row.identifier_type,
      value: row.identifier_value,
      sourceField: row.source_field,
    }));
  }

  /**
   * Get identifiers for multiple logs (batch)
   * More efficient than calling getLogIdentifiers for each log
   */
  async getLogIdentifiersBatch(
    logIds: string[]
  ): Promise<Map<string, IdentifierMatch[]>> {
    if (logIds.length === 0) {
      return new Map();
    }

    const rows = await db
      .selectFrom('log_identifiers')
      .select(['log_id', 'identifier_type', 'identifier_value', 'source_field'])
      .where('log_id', 'in', logIds)
      .execute();

    const result = new Map<string, IdentifierMatch[]>();

    for (const row of rows) {
      const existing = result.get(row.log_id) || [];
      existing.push({
        type: row.identifier_type,
        value: row.identifier_value,
        sourceField: row.source_field,
      });
      result.set(row.log_id, existing);
    }

    return result;
  }
}

export const correlationService = new CorrelationService();
