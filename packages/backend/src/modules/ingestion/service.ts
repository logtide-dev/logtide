import { randomUUID } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { db } from '../../database/index.js';
import { reservoir } from '../../database/reservoir.js';
import type { LogLevel as ReservoirLogLevel, StoredLogRecord } from '@logtide/reservoir';
import type { LogInput } from '@logtide/shared';
import { createQueue } from '../../queue/connection.js';
import { queueSignIns } from '../siem/detectors/trigger.js';
import type { LogEntry } from '../sigma/detection-engine.js';
import { CacheManager } from '../../utils/cache.js';
import { notificationPublisher } from '../streaming/index.js';
import { correlationService, type IdentifierMatch } from '../correlation/service.js';
import { startIdentifierRun } from '../correlation/pattern-registry.js';
import { piiMaskingService } from '../pii-masking/service.js';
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
import { afterWrite, asIngestError, recordNotStored, writeToStorage } from './storage-write.js';
import { storable, storableBatch } from './storable.js';
import { runPipeline, maskPipelineFields } from '../log-pipeline/ingest-stage.js';
import type { ExtractedFields } from '../log-pipeline/types.js';
import { exportCost, ingestMemory, SMALL_COST, valuesCost } from '../otlp/memory-budget.js';

export interface IngestRejection {
  /** Index of the record in the submitted batch, null for one that a hook made. */
  index: number | null;
  /**
   * storage_refused: the database cannot hold the log, whatever its state.
   * storage_failed: it stored the others but not this one.
   * nested_too_deep: over 100 levels of metadata, which not every storage takes.
   */
  reason: 'pii_masking_failed' | 'storage_refused' | 'storage_failed' | 'nested_too_deep';
}

export interface IngestResult {
  received: number;
  rejected: IngestRejection[];
}

const BACKGROUND_WAIT_MS = 10_000;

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

type IngestRecord = BeforeIngestContext['records'][number];

export interface IngestOptions {
  /** Ids to store the logs with, one per log, for a caller that can meet the same logs again. */
  ids?: string[];
}

/**
 * Logs that go through the steps together. Between two steps the logs are worked
 * on in one stretch, so a longer batch is taken in parts: at this size no
 * stretch keeps the other requests waiting for long.
 */
export const PART_SIZE = 2_000;

/** Extracted fields win over the ones of the log. The log itself is not modified. */
function withFields(log: LogInput, fields: ExtractedFields | null): LogInput {
  return fields ? { ...log, metadata: { ...log.metadata, ...fields } } : log;
}

/** Moves a top-level hostname into the metadata; one already there stays. */
function foldHostname(log: LogInput): void {
  const { hostname } = log;
  if (hostname === undefined) return;
  delete log.hostname;
  if (!log.metadata?.hostname) log.metadata = { ...log.metadata, hostname };
}

export class IngestionService {
  /**
   * Ingest logs in batch. A log is either stored or listed in `rejected`;
   * when neither can be said it throws StorageUnavailableError and the whole
   * batch can be sent again. Any other error is a refusal with its own status.
   */
  async ingestLogs(logs: LogInput[], projectId: string, options: IngestOptions = {}): Promise<IngestResult> {
    try {
      if (logs.length <= PART_SIZE) return await this.ingestBatch(logs, projectId, options);
      return await this.ingestInParts(logs, projectId, options);
    } catch (err) {
      throw asIngestError(err);
    }
  }

  /**
   * A part that cannot be stored fails the request like a whole batch does: the
   * sender sends it all again, which repeats the parts already stored rather
   * than losing the others.
   */
  private async ingestInParts(logs: LogInput[], projectId: string, { ids }: IngestOptions): Promise<IngestResult> {
    const total: IngestResult = { received: 0, rejected: [] };
    for (let from = 0; from < logs.length; from += PART_SIZE) {
      if (from > 0) await nextTurn();
      const part = await this.ingestBatch(logs.slice(from, from + PART_SIZE), projectId, {
        ids: ids?.slice(from, from + PART_SIZE),
      });
      total.received += part.received;
      for (const r of part.rejected) total.rejected.push(r.index === null ? r : { ...r, index: r.index + from });
    }
    return total;
  }

  private async ingestBatch(received: LogInput[], projectId: string, { ids }: IngestOptions): Promise<IngestResult> {
    if (received.length === 0) {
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
    const scope = { signal: 'logs' as const, organizationId, projectId };
    // Before the pipeline and masking, which walk the metadata.
    const { records: logs, positions, tooDeep } = storableBatch(received);
    rejected.push(...tooDeep.map((index) => ({ index, reason: 'nested_too_deep' as const })));
    recordNotStored(scope, tooDeep.length, 'refused');

    let entries: IngestEntry[];
    if (organizationId) {
      entries = await this.prepareLogs(logs, positions, organizationId, projectId, rejected);
    } else {
      entries = await Promise.all(
        logs.map(async (log, i) => ({
          index: positions[i],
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
    // Clock skew (#279): observed inside the existing map so a large batch costs
    // one extra subtraction per record and one Date.now() per batch.
    const skewTracker = createSkewTracker(Date.now());
    let records: IngestRecord[] = entries.map(({ index, received, extracted }) => {
      const record = this.toRecord(received, extracted, projectId);
      if (ids && index !== null) record.id = ids[index];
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
      const byteSize = Buffer.byteLength(
        JSON.stringify(
          entries.some((e) => e.extracted)
            ? // What was received: the fields of a pipeline must not use up a limit.
              entries.map((e) => this.toRecord(e.received, null, projectId))
            : records
        )
      );
      // A hook works on its own copy, and the id tells which log a record is
      // about also when the hook replaces it with a copy.
      for (const record of records) {
        record.id ??= randomUUID();
        record.metadata = structuredClone(record.metadata);
      }
      const original = records.slice();
      const hookCtx: BeforeIngestContext = {
        organizationId: organizationId ?? null,
        projectId,
        eventCount: records.length,
        byteSize,
        records,
      };
      await hooks.run('beforeIngest', hookCtx);

      // Tenancy guard: a hook must never move records across projects.
      // Fail closed rather than silently writing into another tenant.
      if (hookCtx.records.some((r) => r.projectId !== projectId)) {
        throw new HookExecutionError(
          'beforeIngest',
          new Error('beforeIngest hook changed record projectId')
        );
      }

      const paired = this.pairWithLogs(hookCtx.records, original, entries);
      records = [];
      entries = [];
      for (const { record, entry } of paired) {
        if (record === null) {
          rejected.push({ index: entry.index, reason: 'nested_too_deep' });
          continue;
        }
        records.push(record);
        entries.push(entry);
      }
      recordNotStored(scope, paired.length - records.length, 'refused');

      if (records.length === 0) {
        this.runAfterIngest(organizationId, projectId, 0, rejected);
        return { received: 0, rejected };
      }
    }

    // Insert via reservoir (raw parametrized SQL with RETURNING *)
    const ingestResult = await writeToStorage(
      records.length,
      scope,
      () => reservoir.ingestReturning(records)
    );
    if (ingestResult.unstored.length > 0) {
      const missing = new Map(ingestResult.unstored.map((row) => [row.index, row]));
      for (const [i, { refused }] of missing) {
        rejected.push({ index: entries[i].index, reason: refused ? 'storage_refused' : 'storage_failed' });
      }
      // The rows returned are the stored ones: keep the entries paired with them.
      entries = entries.filter((_, i) => !missing.has(i));
      if (entries.length === 0) {
        this.runAfterIngest(organizationId, projectId, 0, rejected);
        return { received: 0, rejected };
      }
    }
    afterWrite('Processing of the stored logs', () =>
      this.processStored(entries, ingestResult.rows, organizationId, projectId)
    );
    afterWrite('The afterIngest hook', () =>
      this.runAfterIngest(organizationId, projectId, ingestResult.rows.length, rejected)
    );

    return { received: ingestResult.rows.length, rejected };
  }

  /** What follows from logs that are stored, `rows` paired with `entries`. Nothing of it can change the answer. */
  private processStored(
    entries: IngestEntry[],
    rows: StoredLogRecord[],
    organizationId: string | undefined,
    projectId: string
  ): void {
    // Record resource usage (#212). Fire-and-forget, never blocks ingestion.
    if (organizationId) {
      afterWrite('Metering', () =>
        recordLogIngestion({
          // Without the fields of the pipeline, which are not billed.
          logs: entries.map((e) => e.received),
          eventCount: rows.length,
          organizationId,
          projectId,
        })
      );
    }

    const insertedLogs = rows.map((row) => ({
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

    // The work that keeps the logs themselves after the sender has its answer.
    const after: Promise<unknown>[] = [];

    // Store extracted identifiers (async, non-blocking)
    const identifiersByLog = new Map<number, IdentifierMatch[]>();
    entries.forEach(({ identifiers }, i) => {
      if (identifiers.length > 0) identifiersByLog.set(i, identifiers);
    });
    if (identifiersByLog.size > 0) {
      after.push(
        this.storeIdentifiers(insertedLogs, identifiersByLog, projectId).catch((err) => {
          console.error('[Ingestion] Failed to store identifiers:', err);
        })
      );
    }

    const completeLogs = entries.map((e) => e.complete);

    // Trigger Sigma detection (async, non-blocking) with log IDs
    after.push(
      this.triggerSigmaDetection(completeLogs, insertedLogs, projectId).catch((err) => {
        console.error('[Ingestion] Failed to trigger Sigma detection:', err);
      })
    );

    // Sign-ins for the impossible travel detectors, on their own queue.
    queueSignIns(projectId, () => completeLogs.map((log, i) => ({ ...log, id: insertedLogs[i]?.id ?? '' }))).catch((err) => {
      console.error('[Ingestion] Failed to queue sign-ins:', err);
    });

    // Trigger Exception parsing for error/critical logs (async, non-blocking)
    after.push(
      this.triggerExceptionParsing(completeLogs, insertedLogs, projectId).catch((err) => {
        console.error('[Ingestion] Failed to trigger Exception parsing:', err);
      })
    );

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

    this.holdUntil(after, entries);
  }

  /** Counts the batch against the memory of the exports until the work on it ends. */
  private holdUntil(after: Promise<unknown>[], entries: IngestEntry[]): void {
    const bytes = entries.reduce((sum, { received }) => sum + received.message.length, 0);
    // The logs as they are, without the copies it took to store them.
    const cost =
      exportCost(bytes, { records: entries.length, messages: 0 }) / 3 +
      entries.reduce((sum, { received }) => sum + (received.metadata ? valuesCost(received.metadata) : 0), 0);
    // Smaller ones are not worth counting.
    if (cost < SMALL_COST) return;
    const free = ingestMemory.hold(cost);
    // A queue that never answers must not keep the room for ever.
    const giveUp = setTimeout(free, BACKGROUND_WAIT_MS);
    giveUp.unref();
    void Promise.allSettled(after).then(() => {
      clearTimeout(giveUp);
      free();
    });
  }

  /**
   * Everything between the received logs and the record to store: pipeline on
   * the logs in clear, masking, masking of the extracted fields, identifiers.
   * Masks `logs` in place; the ones that cannot be masked go to `rejected`.
   * `positions` are those of the logs in the submitted batch.
   */
  private async prepareLogs(
    logs: LogInput[],
    positions: number[],
    organizationId: string,
    projectId: string,
    rejected: IngestRejection[]
  ): Promise<IngestEntry[]> {
    const scope = { organizationId, projectId };

    // One set for the logs, their extracted fields and their identifiers.
    // Fail-closed (WS1): without the rules nothing is stored. That they cannot
    // be read is not the fault of the logs, so the sender is asked for them again.
    const ruleSet = await piiMaskingService.getRuleSet(organizationId, projectId);

    const run = await runPipeline(logs, scope);

    // The SDKs send the host name beside the metadata: it goes in before masking,
    // so the same rules apply to it and nothing keeps it as it was sent.
    for (const log of logs) foldHostname(log);

    // Masking works in place: what comes after it needs the clear text too.
    // Without rules nothing changes, so there is nothing to copy.
    const hasRules = piiMaskingService.hasRules(ruleSet);
    const raw = hasRules ? logs.map((log) => ({ ...log, metadata: structuredClone(log.metadata) })) : logs;

    // PII masking: apply before DB insert so sensitive data never touches disk.
    // Fail-closed (WS1): records whose masking fails are rejected, never stored.
    // Without a thread for a rule (RegexBusyError) the sender is asked for the batch again.
    const masking = piiMaskingService.startRun(organizationId);
    const failed = new Set(await piiMaskingService.maskLogBatch(logs, organizationId, projectId, ruleSet, masking));
    if (failed.size > 0) {
      rejected.push(...[...failed].map((i) => ({ index: positions[i], reason: 'pii_masking_failed' as const })));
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
    if (failed.size === logs.length) return [];

    const fields = run
      ? await maskPipelineFields(
          run,
          logs.map((log, i) => ({ raw: raw[i], masked: failed.has(i) ? null : log })),
          ruleSet,
          scope,
          masking
        )
      : [];

    const hashOf = async (value: string) => piiMaskingService.hashWith(ruleSet, value);
    const complete = logs.map((log, i) =>
      withFields(log, fields[i] && Object.keys(fields[i]).length > 0 ? fields[i] : null)
    );
    const inClear = hasRules ? raw.map((log, i) => withFields(log, run?.batch.logs[i].merged ?? null)) : [];
    const identifying = startIdentifierRun(organizationId);
    // An error here comes back for each log below, where it is counted.
    await correlationService.prepareIdentifiers([...inClear, ...complete], organizationId, identifying).catch(() => {});

    const entries: IngestEntry[] = [];
    for (let i = 0; i < logs.length; i++) {
      if (failed.has(i)) continue;
      const received = logs[i];
      const extracted = complete[i] === received ? null : fields[i];
      // Note: org_id and project_id are excluded from extraction to avoid storing useless data
      const identifiers = await this.extractIdentifiers(organizationId, projectId, () =>
        hasRules
          ? correlationService.extractStorableIdentifiers(
              inClear[i],
              complete[i],
              organizationId,
              projectId,
              hashOf,
              identifying
            )
          : correlationService.extractIdentifiersAsync(complete[i], organizationId, projectId, identifying)
      );
      entries.push({ index: positions[i], received, complete: complete[i], extracted, identifiers });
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
  ): IngestRecord {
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
      service: log.service,
      level: log.level as ReservoirLogLevel,
      message: log.message,
      metadata: hasMetadata ? metadata : undefined,
      traceId: log.trace_id || undefined,
      spanId: (log as { span_id?: string }).span_id || undefined,
      sessionId: (log as { session_id?: string }).session_id || undefined,
    };
  }

  /**
   * The entries of the records a hook left, which it may have filtered, put in
   * another order, changed, or replaced with copies. A record that is about one
   * of the logs is billed as that log and rejected at its position; what comes
   * after the storage reads the record as the hook left it. Any other record is
   * the hook's own. Null for a record the hook made impossible to store.
   */
  private pairWithLogs(
    records: IngestRecord[],
    original: IngestRecord[],
    entries: IngestEntry[]
  ): Array<{ record: IngestRecord | null; entry: IngestEntry }> {
    const byRecord = new Map(original.map((r, i) => [r, entries[i]]));
    const byId = new Map(original.map((r, i) => [r.id, entries[i]]));
    // The records themselves come first: a hook can add a copy next to one.
    const free = new Set(entries);
    for (const record of records) free.delete(byRecord.get(record)!);

    // Fields only the pipeline made are not billed on the hook's own records either.
    const sent = new Set(entries.flatMap((e) => Object.keys(e.received.metadata ?? {})));
    const extracted = new Set(entries.flatMap((e) => Object.keys(e.extracted ?? {})).filter((key) => !sent.has(key)));

    const usedIds = new Set<string>();
    return records.map((left) => {
      let entry = byRecord.get(left);
      if (!entry) {
        const copied = byId.get(left.id);
        if (copied && free.delete(copied)) entry = copied;
      }
      let record = storable(left);
      if (record === null) return { record, entry: entry ?? this.hookEntry(this.toLog(left), extracted) };
      // Two rows cannot have one id.
      if (record.id !== undefined && usedIds.has(record.id)) record = { ...record, id: randomUUID() };
      if (record.id !== undefined) usedIds.add(record.id);

      const complete = this.toLog(record);
      if (!entry) return { record, entry: this.hookEntry(complete, extracted) };
      // A hook that takes a value out of a log takes it out of the identifiers too.
      const text = entry.identifiers.length > 0 ? `${complete.message}\n${JSON.stringify(complete.metadata ?? {})}` : '';
      const identifiers = entry.identifiers.filter(({ value }) => text.includes(value));
      return { record, entry: { ...entry, complete, identifiers } };
    });
  }

  /** The log view of a record, for the consumers after the storage. */
  private toLog(r: IngestRecord): LogInput {
    return {
      time: r.time,
      service: r.service,
      level: r.level,
      message: r.message,
      metadata: r.metadata,
      trace_id: r.traceId,
      span_id: r.spanId,
      session_id: r.sessionId,
    } as LogInput;
  }

  /** The entry of a record a hook made itself. */
  private hookEntry(complete: LogInput, extracted: Set<string>): IngestEntry {
    const received =
      complete.metadata && extracted.size > 0
        ? {
            ...complete,
            metadata: Object.fromEntries(Object.entries(complete.metadata).filter(([key]) => !extracted.has(key))),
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
