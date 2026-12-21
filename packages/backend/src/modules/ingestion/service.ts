import { db } from '../../database/index.js';
import { reservoir } from '../../database/reservoir.js';
import type { LogLevel as ReservoirLogLevel } from '@logtide/reservoir';
import type { LogInput } from '@logtide/shared';
import { createQueue } from '../../queue/connection.js';
import type { LogEntry } from '../sigma/detection-engine.js';
import { CacheManager } from '../../utils/cache.js';
import { notificationPublisher } from '../streaming/index.js';
import { correlationService, type IdentifierMatch } from '../correlation/service.js';
import { piiMaskingService, type CompiledRuleSet } from '../pii-masking/service.js';
import { projectsService } from '../projects/service.js';
import { extractHostname } from './routes.js';
import { recordLogIngestion, metering } from '../metering/index.js';
import { assertOrganizationActive, assertWithinUsageQuota } from '../../capabilities/index.js';
import { context } from '@logtide/shared/context';
import { hooks, HookExecutionError } from '../../hooks/index.js';
import type { BeforeIngestContext } from '../../hooks/index.js';
import { hub } from '@logtide/core';
import { isInternalLoggingEnabled } from '../../utils/internal-logger.js';
import { createSkewTracker } from './skew.js';
import { asIngestError, writeToStorage } from './storage-write.js';
import { runPipeline, maskPipelineFields } from '../log-pipeline/ingest-stage.js';
import type { ExtractedFields } from '../log-pipeline/types.js';

export interface IngestRejection {
  /** Index of the record in the submitted batch. */
  index: number;
  /**
   * storage_refused: the database cannot hold the log, whatever its state.
   * storage_failed: it stored the others but not this one.
   */
  reason: 'pii_masking_failed' | 'storage_refused' | 'storage_failed';
}

export interface IngestResult {
  received: number;
  rejected: IngestRejection[];
}

/** A log on its way to the storage. */
interface IngestEntry {
  /** Position in the submitted batch, null for a record made by a hook. */
  index: number | null;
  /** The log as received, masked: this is what is billed. */
  received: LogInput;
  /** The same with the fields of the pipeline: this is what everything after the storage reads. */
  complete: LogInput;
  extracted: ExtractedFields | null;
  identifiers: IdentifierMatch[];
}

/** Extracted fields win over the ones of the log. The log itself is not modified. */
function withFields(log: LogInput, fields: ExtractedFields | null): LogInput {
  return fields ? { ...log, metadata: { ...log.metadata, ...fields } } : log;
}

/**
 * Remove null characters (\u0000) that PostgreSQL doesn't support in text fields.
 */
function sanitizeForPostgres<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.replace(/\u0000/g, '') as T;
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeForPostgres) as T;
  }
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      result[k] = sanitizeForPostgres(v);
    }
    return result as T;
  }
  return value;
}

export class IngestionService {
  /**
   * Ingest logs in batch. A log is either stored or listed in `rejected`;
   * when neither can be said it throws StorageUnavailableError and the whole
   * batch can be sent again. Any other error is a refusal with its own status.
   */
  async ingestLogs(logs: LogInput[], projectId: string): Promise<IngestResult> {
    try {
      return await this.ingestBatch(logs, projectId);
    } catch (err) {
      throw asIngestError(err);
    }
  }

  private async ingestBatch(logs: LogInput[], projectId: string): Promise<IngestResult> {
    if (logs.length === 0) {
      return { received: 0, rejected: [] };
    }

    // Get project to find organization_id for custom patterns
    const project = await db
      .selectFrom('projects')
      .select(['organization_id'])
      .where('id', '=', projectId)
      .executeTakeFirst();

    const organizationId = project?.organization_id;

    // A paused organization stores nothing. Same organization the quota block
    // below uses (the project's), served from the capability cache.
    if (organizationId) {
      await assertOrganizationActive(organizationId);
    }

    // Capability: hard-block ingestion when over a usage quota (#214), before
    // any work is done for the logs.
    // Reads only the in-memory over-quota flag (no DB on the hot path).
    // Guarded: only assert when the request context org matches the project org; anonymous/missing-org ingestion is never blocked.
    if (organizationId && context.currentOrNull()?.organizationId === organizationId) {
      await assertWithinUsageQuota('ingestion.max_bytes_monthly');
      await assertWithinUsageQuota('ingestion.max_events_monthly');
      await assertWithinUsageQuota('storage.max_bytes');
      await assertWithinUsageQuota('telemetry.max_bytes_monthly');
    }

    const rejected: IngestRejection[] = [];
    let entries: IngestEntry[];
    if (organizationId) {
      entries = await this.prepareLogs(logs, organizationId, projectId, rejected);
    } else {
      entries = await Promise.all(
        logs.map(async (log, index) => ({
          index,
          received: log,
          complete: log,
          extracted: null,
          identifiers: await this.extractIdentifiers(null, projectId, async () =>
            correlationService.extractIdentifiers(log, new Set([projectId.toLowerCase()]))
          ),
        }))
      );
    }

    if (entries.length === 0) {
      this.runAfterIngest(organizationId, projectId, 0, rejected);
      return { received: 0, rejected };
    }

    // Convert logs to reservoir LogRecord format
    // Note: reservoir handles null byte sanitization internally
    // Clock skew (#279): observed inside the existing map so a large batch costs
    // one extra subtraction per record and one Date.now() per batch.
    const skewTracker = createSkewTracker(Date.now());
    let records: BeforeIngestContext['records'] = entries.map(({ received, extracted }) => {
      const record = this.toRecord(received, extracted, projectId);
      skewTracker.observe(record.time);
      return record;
    });

    // Clock skew signal (#279). Fire-and-forget, never rejects: the records above
    // are written unchanged. Guarded on organizationId like the other ingestion
    // health counters, since anonymous ingestion has no org to attribute to.
    const skew = skewTracker.summary();
    if (skew && organizationId) {
      metering.record({
        type: 'ingestion.timestamp_skew',
        quantity: skew.count,
        organizationId,
        projectId,
        metadata: { maxPastMs: skew.maxPastMs, maxFutureMs: skew.maxFutureMs },
      });
    }

    // Lifecycle hook (#216): last interception point before the reservoir
    // write. Hooks may reject (throw) or mutate/replace `records`.
    // hasHandlers guard keeps the OSS no-hooks path at zero overhead
    // (no byteSize computation, no ctx allocation).
    if (hooks.hasHandlers('beforeIngest')) {
      const originalRecords = records.slice();
      const hookCtx: BeforeIngestContext = {
        organizationId: organizationId ?? null,
        projectId,
        eventCount: records.length,
        // What was received: the fields of a pipeline must not use up a limit.
        byteSize: Buffer.byteLength(
          JSON.stringify(
            entries.some((e) => e.extracted)
              ? entries.map((e) => this.toRecord(e.received, null, projectId))
              : records
          )
        ),
        records,
      };
      await hooks.run('beforeIngest', hookCtx);
      records = hookCtx.records;

      // Tenancy guard: a hook must never move records across projects.
      // Fail closed rather than silently writing into another tenant.
      if (records.some((r) => r.projectId !== projectId)) {
        throw new HookExecutionError(
          'beforeIngest',
          new Error('beforeIngest hook changed record projectId')
        );
      }

      if (records.length === 0) {
        this.runAfterIngest(organizationId, projectId, 0, rejected);
        return { received: 0, rejected };
      }

      // Realign the entries with the (possibly filtered/reordered/replaced)
      // records, so downstream consumers that pair logs[i] with
      // insertedLogs[i] (sigma, exception parsing, metering, correlation)
      // never see phantom entries.
      const changed =
        records.length !== originalRecords.length ||
        records.some((r, i) => originalRecords[i] !== r);
      if (changed) {
        const entryOf = new Map(originalRecords.map((r, i) => [r, entries[i]]));
        const extractedKeys = new Set(entries.flatMap((e) => Object.keys(e.extracted ?? {})));
        entries = records.map((r) => entryOf.get(r) ?? this.hookEntry(r, extractedKeys));
      }
    }

    // Insert via reservoir (raw parametrized SQL with RETURNING *)
    const ingestResult = await writeToStorage(
      records.length,
      { signal: 'logs', organizationId, projectId },
      () => reservoir.ingestReturning(records)
    );
    if (ingestResult.unstored.length > 0) {
      const missing = new Map(ingestResult.unstored.map((row) => [row.index, row]));
      for (const [i, { refused }] of missing) {
        const { index } = entries[i];
        // A record made by a hook is not one the sender can recognize.
        if (index !== null) rejected.push({ index, reason: refused ? 'storage_refused' : 'storage_failed' });
      }
      // The rows returned are the stored ones: keep the entries paired with them.
      entries = entries.filter((_, i) => !missing.has(i));
      if (entries.length === 0) {
        this.runAfterIngest(organizationId, projectId, 0, rejected);
        return { received: 0, rejected };
      }
    }
    const insertedLogs = ingestResult.rows.map((row: { id: string; time: Date; projectId: string; service: string; level: string; message: string; metadata?: Record<string, unknown>; traceId?: string; spanId?: string; sessionId?: string }) => ({
      id: row.id,
      time: row.time,
      project_id: row.projectId,
      service: row.service,
      level: row.level,
      message: row.message,
      metadata: row.metadata,
      trace_id: row.traceId,
      span_id: row.spanId,
      session_id: row.sessionId,
    }));

    // Store extracted identifiers (async, non-blocking)
    const identifiersByLog = new Map<number, IdentifierMatch[]>();
    entries.forEach(({ identifiers }, i) => {
      if (identifiers.length > 0) identifiersByLog.set(i, identifiers);
    });
    if (identifiersByLog.size > 0) {
      this.storeIdentifiers(insertedLogs, identifiersByLog, projectId).catch((err) => {
        console.error('[Ingestion] Failed to store identifiers:', err);
      });
    }

    const completeLogs = entries.map((e) => e.complete);

    // Trigger Sigma detection (async, non-blocking) with log IDs
    this.triggerSigmaDetection(completeLogs, insertedLogs, projectId).catch((err) => {
      console.error('[Ingestion] Failed to trigger Sigma detection:', err);
    });

    // Trigger Exception parsing for error/critical logs (async, non-blocking)
    this.triggerExceptionParsing(completeLogs, insertedLogs, projectId).catch((err) => {
      console.error('[Ingestion] Failed to trigger Exception parsing:', err);
    });

    // Mark the project as having logs (debounced in-memory, fire-and-forget)
    projectsService.markHasData(projectId, 'logs').catch(() => {});

    // Invalidate query caches for this project (async, non-blocking)
    CacheManager.invalidateProjectQueries(projectId).catch((err) => {
      console.error('[Ingestion] Failed to invalidate cache:', err);
    });

    // Publish notification for live tail (uses PostgreSQL LISTEN/NOTIFY)
    // Extract log IDs for the notification payload
    const logIds = insertedLogs.map((log) => log.id);
    notificationPublisher.publishLogIngestion(projectId, logIds).catch((err) => {
      console.error('[Ingestion] Failed to publish notification:', err);
    });

    // Record resource usage (#212). Fire-and-forget, never blocks ingestion.
    if (organizationId) {
      recordLogIngestion({
        // Without the fields of the pipeline, which are not billed.
        logs: entries.map((e) => e.received),
        eventCount: insertedLogs.length,
        organizationId,
        projectId,
      });
    }

    this.runAfterIngest(organizationId, projectId, insertedLogs.length, rejected);

    return { received: insertedLogs.length, rejected };
  }

  /**
   * Everything between the received logs and the record to store: pipeline on
   * the logs in clear, masking, masking of the extracted fields, identifiers.
   * Masks `logs` in place; the ones that cannot be masked go to `rejected`.
   */
  private async prepareLogs(
    logs: LogInput[],
    organizationId: string,
    projectId: string,
    rejected: IngestRejection[]
  ): Promise<IngestEntry[]> {
    const scope = { organizationId, projectId };

    // One set for the logs, their extracted fields and their identifiers.
    // Fail-closed (WS1): without the rules nothing can be stored.
    let ruleSet: CompiledRuleSet | null = null;
    try {
      ruleSet = await piiMaskingService.getRuleSet(organizationId, projectId);
    } catch (err) {
      console.error('[PII] Failed to compile masking rules, failing batch closed:', err);
    }

    const run = ruleSet ? await runPipeline(logs, scope) : null;

    // Masking works in place: what comes after it needs the clear text too.
    // Without rules nothing changes, so there is nothing to copy.
    const hasRules = ruleSet !== null && piiMaskingService.hasRules(ruleSet);
    const raw = hasRules ? logs.map((log) => ({ ...log, metadata: structuredClone(log.metadata) })) : logs;

    // PII masking: apply before DB insert so sensitive data never touches disk.
    // Fail-closed (WS1): records whose masking fails are rejected, never stored.
    const failed = new Set(
      ruleSet
        ? await piiMaskingService.maskLogBatch(logs, organizationId, projectId, ruleSet)
        : logs.keys()
    );
    if (failed.size > 0) {
      rejected.push(...[...failed].map((index) => ({ index, reason: 'pii_masking_failed' as const })));
      metering.record({
        type: 'ingestion.pii_rejected',
        quantity: failed.size,
        organizationId,
        projectId,
      });
      if (isInternalLoggingEnabled()) {
        hub.captureLog('error', '[Ingestion] Rejected logs: PII masking failed', {
          organizationId,
          projectId,
          rejectedCount: failed.size,
        });
      }
    }
    if (!ruleSet || failed.size === logs.length) return [];

    const fields = run
      ? await maskPipelineFields(
          run,
          logs.map((log, i) => ({ raw: raw[i], masked: failed.has(i) ? null : log })),
          ruleSet,
          scope
        )
      : [];

    const hashOf = async (value: string) => piiMaskingService.hashWith(ruleSet, value);
    const entries: IngestEntry[] = [];
    for (let index = 0; index < logs.length; index++) {
      if (failed.has(index)) continue;
      const received = logs[index];
      const extracted = fields[index] && Object.keys(fields[index]).length > 0 ? fields[index] : null;
      const complete = withFields(received, extracted);
      // Note: org_id and project_id are excluded from extraction to avoid storing useless data
      const identifiers = await this.extractIdentifiers(organizationId, projectId, () =>
        hasRules
          ? correlationService.extractStorableIdentifiers(
              withFields(raw[index], run?.batch.logs[index].merged ?? null),
              complete,
              organizationId,
              projectId,
              hashOf
            )
          : correlationService.extractIdentifiersAsync(complete, organizationId, projectId)
      );
      entries.push({ index, received, complete, extracted, identifiers });
    }
    return entries;
  }

  /** Identifiers are an enrichment, not safety: a failure is counted and the log is stored. */
  private async extractIdentifiers(
    organizationId: string | null,
    projectId: string,
    extract: () => Promise<IdentifierMatch[]>
  ): Promise<IdentifierMatch[]> {
    try {
      return await extract();
    } catch (err) {
      console.warn('[Ingestion] Failed to extract identifiers from log:', err);
      if (organizationId) {
        metering.record({
          type: 'ingestion.identifier_failed',
          quantity: 1,
          organizationId,
          projectId,
          metadata: { stage: 'extract' },
        });
      }
      return [];
    }
  }

  private toRecord(
    log: LogInput,
    extracted: ExtractedFields | null,
    projectId: string
  ): BeforeIngestContext['records'][number] {
    // Extract hostname if not already set in metadata
    const hostname = log.metadata?.hostname || extractHostname(log);

    const metadata = {
      ...log.metadata,
      ...(hostname && { hostname }),
      ...extracted,
    };

    const hasMetadata = Object.keys(metadata).length > 0;

    return {
      time: typeof log.time === 'string' ? new Date(log.time) : log.time,
      projectId,
      service: sanitizeForPostgres(log.service),
      level: log.level as ReservoirLogLevel,
      message: sanitizeForPostgres(log.message),
      metadata: hasMetadata ? sanitizeForPostgres(metadata) : undefined,
      traceId: sanitizeForPostgres(log.trace_id) || undefined,
      spanId: sanitizeForPostgres((log as { span_id?: string }).span_id) || undefined,
      sessionId: sanitizeForPostgres((log as { session_id?: string }).session_id) || undefined,
    };
  }

  /**
   * The entry of a record a hook made: a log view for downstream consumers.
   * The hook may have copied one of ours, so the fields that the pipeline
   * extracted in this batch are left out of what is billed.
   */
  private hookEntry(r: BeforeIngestContext['records'][number], extractedKeys: Set<string>): IngestEntry {
    const complete = {
      time: r.time,
      service: r.service,
      level: r.level,
      message: r.message,
      metadata: r.metadata,
      trace_id: r.traceId,
    } as LogInput;
    const received =
      r.metadata && extractedKeys.size > 0
        ? {
            ...complete,
            metadata: Object.fromEntries(Object.entries(r.metadata).filter(([key]) => !extractedKeys.has(key))),
          }
        : complete;
    return { index: null, received, complete, extracted: null, identifiers: [] };
  }

  private runAfterIngest(
    organizationId: string | undefined,
    projectId: string,
    acceptedCount: number,
    rejected: IngestRejection[]
  ): void {
    if (!hooks.hasHandlers('afterIngest')) return;
    void hooks.runAfter('afterIngest', {
      organizationId: organizationId ?? null,
      projectId,
      acceptedCount,
      rejectedCount: rejected.length,
      rejectionReasons: [...new Set(rejected.map((r) => r.reason))],
    });
  }

  /**
   * Store extracted identifiers for logs
   */
  private async storeIdentifiers(
    insertedLogs: any[],
    identifiersByLog: Map<number, IdentifierMatch[]>,
    projectId: string
  ): Promise<void> {
    try {
      // Get project to find organization_id
      const project = await db
        .selectFrom('projects')
        .select(['organization_id'])
        .where('id', '=', projectId)
        .executeTakeFirst();

      if (!project) {
        console.warn(`[Ingestion] Project not found for storing identifiers: ${projectId}`);
        return;
      }

      const logsWithContext = insertedLogs.map((log) => ({
        id: log.id,
        time: log.time,
        projectId: projectId,
        organizationId: project.organization_id,
      }));

      await correlationService.storeIdentifiers(logsWithContext, identifiersByLog);

      const totalIdentifiers = Array.from(identifiersByLog.values()).reduce(
        (sum, ids) => sum + ids.length,
        0
      );
      console.log(`[Ingestion] Stored ${totalIdentifiers} identifiers for ${identifiersByLog.size} logs`);
    } catch (error) {
      console.error('[Ingestion] Error storing identifiers:', error);
      if (isInternalLoggingEnabled()) {
        hub.captureLog('warn', '[Ingestion] Failed to store identifiers', {
          projectId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      // Don't throw - ingestion should succeed even if identifier storage fails
    }
  }

  /**
   * Trigger Sigma detection job for ingested logs
   */
  private async triggerSigmaDetection(logs: LogInput[], insertedLogs: any[], projectId: string): Promise<void> {
    try {
      // Get project to find organization_id
      const project = await db
        .selectFrom('projects')
        .select(['organization_id'])
        .where('id', '=', projectId)
        .executeTakeFirst();

      if (!project) {
        console.warn(`[Ingestion] Project not found: ${projectId}`);
        return;
      }

      // Convert logs to LogEntry format for detection engine with IDs
      const logEntries: Array<LogEntry & { id: string }> = logs.map((log, index) => ({
        id: insertedLogs[index]?.id || '',
        service: log.service,
        level: log.level,
        message: log.message,
        metadata: log.metadata,
        trace_id: log.trace_id,
        time: log.time,
      }));

      // Queue Sigma detection job. One immediate retry; a second failure is
      // fail-open for a SIEM, so it must be loudly visible (WS1).
      const detectionQueue = createQueue('sigma-detection');
      const jobPayload = {
        logs: logEntries,
        organizationId: project.organization_id,
        projectId,
      };
      try {
        await detectionQueue.add('detect-logs', jobPayload);
      } catch {
        try {
          await detectionQueue.add('detect-logs', jobPayload);
        } catch (err) {
          metering.record({
            type: 'ingestion.detection_enqueue_failed',
            quantity: logEntries.length,
            organizationId: project.organization_id,
            projectId,
          });
          if (isInternalLoggingEnabled()) {
            hub.captureLog('error', '[Ingestion] Sigma detection enqueue failed after retry', {
              organizationId: project.organization_id,
              projectId,
              logCount: logEntries.length,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          console.error('[Ingestion] Sigma detection enqueue failed after retry:', err);
          return;
        }
      }

      console.log(`[Ingestion] Queued Sigma detection for ${logs.length} logs`);
    } catch (error) {
      console.error('[Ingestion] Error triggering Sigma detection:', error);
      // Don't throw - ingestion should succeed even if detection queueing fails
    }
  }

  /**
   * Trigger Exception parsing job for error/critical logs
   */
  private async triggerExceptionParsing(logs: LogInput[], insertedLogs: any[], projectId: string): Promise<void> {
    try {
      // Filter only error/critical logs
      const errorLogs = logs
        .map((log, index) => ({ log, inserted: insertedLogs[index] }))
        .filter(({ log }) => log.level === 'error' || log.level === 'critical')
        .map(({ log, inserted }) => ({
          id: inserted?.id || '',
          message: log.message,
          level: log.level as 'error' | 'critical',
          service: log.service,
          metadata: log.metadata,
        }));

      if (errorLogs.length === 0) {
        return;
      }

      // Get project to find organization_id
      const project = await db
        .selectFrom('projects')
        .select(['organization_id'])
        .where('id', '=', projectId)
        .executeTakeFirst();

      if (!project) {
        console.warn(`[Ingestion] Project not found for exception parsing: ${projectId}`);
        return;
      }

      // Queue exception parsing job. One immediate retry; second failure is
      // loudly visible (WS1).
      const exceptionQueue = createQueue('exception-parsing');
      const exceptionPayload = {
        logs: errorLogs,
        organizationId: project.organization_id,
        projectId,
      };
      try {
        await exceptionQueue.add('parse-exceptions', exceptionPayload);
      } catch {
        try {
          await exceptionQueue.add('parse-exceptions', exceptionPayload);
        } catch (err) {
          metering.record({
            type: 'ingestion.exception_enqueue_failed',
            quantity: errorLogs.length,
            organizationId: project.organization_id,
            projectId,
          });
          if (isInternalLoggingEnabled()) {
            hub.captureLog('error', '[Ingestion] Exception parsing enqueue failed after retry', {
              organizationId: project.organization_id,
              projectId,
              logCount: errorLogs.length,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          console.error('[Ingestion] Exception parsing enqueue failed after retry:', err);
          return;
        }
      }

      console.log(`[Ingestion] Queued exception parsing for ${errorLogs.length} error/critical logs`);
    } catch (error) {
      console.error('[Ingestion] Error triggering exception parsing:', error);
      // Don't throw - ingestion should succeed even if exception parsing queueing fails
    }
  }

  /**
   * Get log statistics (reservoir: works with any engine)
   */
  async getStats(projectId: string, from?: Date, to?: Date) {
    const effectiveFrom = from || new Date(0);
    const effectiveTo = to || new Date();

    const topResult = await reservoir.topValues({
      field: 'level',
      projectId,
      from: effectiveFrom,
      to: effectiveTo,
      limit: 20, // enough for all log levels
    });

    const byLevel: Record<string, number> = {};
    let total = 0;
    for (const v of topResult.values) {
      byLevel[v.value] = v.count;
      total += v.count;
    }

    return { total, by_level: byLevel };
  }
}

export const ingestionService = new IngestionService();
