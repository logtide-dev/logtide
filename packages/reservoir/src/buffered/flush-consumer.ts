import type { StorageEngine } from '../core/storage-engine.js';
import { isWriteFailed } from '../core/ingest-outcome.js';
import type { LogRecord, SpanRecord, MetricRecord } from '../core/types.js';
import type {
  BufferRecord,
  BufferRecordKind,
  BufferTransport,
  BufferBatch,
  FlushConfig,
  FlushLogger,
  LostRecords,
  RetryConfig,
} from './types.js';
import { defaultFlushLogger } from './types.js';
import type { CircuitBreaker } from './circuit-breaker.js';
import type { BufferMetrics } from './metrics.js';

const KINDS: readonly BufferRecordKind[] = ['log', 'span', 'metric'];

/**
 * How long the records of a batch are written project by project. The Redis
 * transport gives a batch to another consumer after 30 seconds.
 */
const BY_PROJECT_MS = 20_000;

/** A record that is not stored while the write of the others went through. */
interface LeftRecord {
  record: BufferRecord;
  reason: LostRecords['reason'];
}

/** What became of the records of one kind. */
interface KindOutcome {
  kind: BufferRecordKind;
  stored: number;
  /** The write of these has to be made again. */
  failed: BufferRecord[];
  /** Set with `failed`. */
  error?: Error;
  /** Again, a write with these would only store the others twice. */
  left: LeftRecord[];
}

function jitteredBackoff(baseMs: number, attempt: number): number {
  const exp = baseMs * 2 ** Math.max(0, attempt - 1);
  return exp + Math.random() * baseMs;
}

export class FlushConsumer {
  private readonly logger: FlushLogger;

  constructor(
    private readonly shardId: number,
    private readonly transport: BufferTransport,
    private readonly engine: StorageEngine,
    private readonly flushConfig: FlushConfig,
    private readonly retryConfig: RetryConfig,
    private readonly metrics: BufferMetrics,
    private readonly breaker: CircuitBreaker,
    logger?: FlushLogger,
    /** Told about records that end in the DLQ. */
    private readonly onLost?: (lost: LostRecords) => void,
  ) {
    this.logger = logger ?? defaultFlushLogger;
  }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let batch: BufferBatch | null;
      try {
        batch = await this.transport.dequeue(
          this.shardId,
          this.flushConfig.maxBatchSize,
          this.flushConfig.maxBatchAgeMs,
        );
      } catch (err) {
        this.logger.warn(`[FlushConsumer shard=${this.shardId}] dequeue error`, { err });
        await sleep(100);
        continue;
      }
      if (signal.aborted) return;
      if (!batch || batch.records.length === 0) continue;
      try {
        await this.flushBatch(batch);
      } catch (err) {
        // the transport did not take the ack or nack: it redelivers the batch.
        this.logger.warn(`[FlushConsumer shard=${this.shardId}] could not settle a batch`, { err });
        await sleep(100);
      }
    }
  }

  private async flushBatch(batch: BufferBatch): Promise<void> {
    const started = Date.now();

    // run the three ingest calls independently so one kind's failure does not
    // force the others to be retried (and re-inserted). storage engines
    // tolerate occasional duplicates, but avoiding preventable ones is nicer.
    const last = batch.attempt >= this.retryConfig.maxAttempts;
    const outcomes = await Promise.all(
      KINDS.map((kind) => this.writeKind(kind, batch.records.filter((r) => r.kind === kind), last)),
    );
    const duration = Date.now() - started;

    const failed = outcomes.filter((o) => o.error);
    for (const { kind, stored, error } of outcomes) {
      if (error) this.metrics.observeFlushFailure(kind, this.shardId, error);
      else if (stored > 0) this.metrics.observeFlushSuccess(kind, this.shardId, stored, duration);
    }

    if (failed.length === 0) {
      this.breaker.recordSuccess();
      const left = outcomes.flatMap((o) => o.left);
      if (left.length === 0) await this.transport.ack(batch);
      else await this.toDlq(batch, left, 'not accepted by the storage');
      return;
    }

    this.breaker.recordFailure();
    const firstErr = failed[0].error;
    this.logger.warn(
      `[FlushConsumer shard=${this.shardId}] flush failed (attempt ${batch.attempt})`,
      { err: firstErr, failedKinds: failed.map((o) => o.kind) },
    );

    if (last) {
      // only what never made it to storage.
      const lost = outcomes.flatMap((o) => [...o.left, ...o.failed.map((record) => ({ record, reason: 'unavailable' as const }))]);
      await this.toDlq(batch, lost, String(firstErr));
    } else {
      // no ack: the whole batch is redelivered because BufferTransport does not
      // support partial acks. the succeeded kinds are re-ingested then; storage
      // engines tolerate the rare duplicate for observability workloads.
      await sleep(jitteredBackoff(this.retryConfig.baseDelayMs, batch.attempt));
    }
  }

  /**
   * Writes the records of a shard together, and those of each project alone
   * where one project could cost the others theirs: on the last attempt, and
   * for the rows a search for refused ones did not get to.
   */
  private async writeKind(kind: BufferRecordKind, records: BufferRecord[], last: boolean): Promise<KindOutcome> {
    const deadline = Date.now() + BY_PROJECT_MS;
    const out = await this.write(kind, records);

    if (out.error && last) {
      const projects = byProject(out.failed);
      if (projects.length > 1) {
        out.failed = [];
        const { error } = out;
        for (const own of projects) {
          const one = Date.now() < deadline ? await this.write(kind, own) : { stored: 0, failed: own, left: [], error };
          out.stored += one.stored;
          out.failed.push(...one.failed);
          out.left.push(...one.left);
        }
        if (out.failed.length === 0) out.error = undefined;
      }
    }

    const unsearched = out.left.filter((l) => l.reason === 'unsearched').map((l) => l.record);
    if (unsearched.length === 0) return out;
    out.left = out.left.filter((l) => l.reason !== 'unsearched');
    for (let rest of byProject(unsearched)) {
      while (rest.length > 0) {
        const one: Pick<KindOutcome, 'stored' | 'failed' | 'left'> =
          Date.now() < deadline ? await this.write(kind, rest) : { stored: 0, failed: rest, left: [] };
        out.stored += one.stored;
        // The others of the batch are stored: nothing asks for all of it again.
        out.left.push(...one.failed.map((record) => ({ record, reason: 'unsearched' as const })));
        out.left.push(...one.left.filter((l) => l.reason !== 'unsearched'));
        const next = one.left.filter((l) => l.reason === 'unsearched').map((l) => l.record);
        if (next.length === rest.length) {
          out.left.push(...next.map((record) => ({ record, reason: 'unsearched' as const })));
          break;
        }
        rest = next;
      }
    }
    return out;
  }

  /** Engines report a failed write in the result as well as by rejecting. */
  private async write(kind: BufferRecordKind, records: BufferRecord[]): Promise<KindOutcome> {
    if (records.length === 0) return { kind, stored: 0, failed: [], left: [] };
    const payloads = records.map((r) => r.payload);
    try {
      const result =
        kind === 'log'
          ? await this.engine.ingest(payloads as LogRecord[])
          : kind === 'span'
            ? await this.engine.ingestSpans(payloads as SpanRecord[])
            : await this.engine.ingestMetrics(payloads as MetricRecord[]);
      if (isWriteFailed(result)) {
        const { code, error } = result.errors?.[0] ?? {};
        // the text of a database error can quote a record.
        return { kind, stored: 0, failed: records, left: [], error: new Error(code ? `storage error ${code}` : error ?? 'not stored') };
      }
      const left = (result.unstored ?? []).map((row) => ({
        record: records[row.index],
        reason: row.reason ?? (row.refused ? ('refused' as const) : ('partial' as const)),
      }));
      return { kind, stored: records.length - left.length, failed: [], left };
    } catch (err) {
      return { kind, stored: 0, failed: records, left: [], error: err instanceof Error ? err : new Error(String(err)) };
    }
  }

  /** Ends the batch, keeping `lost` of it in the DLQ. */
  private async toDlq(batch: BufferBatch, lost: LeftRecord[], reason: string): Promise<void> {
    await this.transport.nack({ ...batch, records: lost.map((l) => l.record) }, reason, batch.attempt);
    const counts = new Map<string, LostRecords>();
    for (const { record, reason: why } of lost) {
      const key = `${record.kind}|${record.projectId}|${why}`;
      const count = counts.get(key);
      if (count) count.count++;
      else counts.set(key, { kind: record.kind, projectId: record.projectId, reason: why, count: 1 });
    }
    for (const kind of KINDS) {
      const n = lost.filter((l) => l.record.kind === kind).length;
      if (n > 0) this.metrics.recordDlq(kind, this.shardId, n);
    }
    for (const count of counts.values()) {
      try {
        this.onLost?.(count);
      } catch (err) {
        this.logger.warn(`[FlushConsumer shard=${this.shardId}] could not report lost records`, { err });
      }
    }
  }
}

function byProject(records: BufferRecord[]): BufferRecord[][] {
  const projects = new Map<string, BufferRecord[]>();
  for (const record of records) {
    const own = projects.get(record.projectId);
    if (own) own.push(record);
    else projects.set(record.projectId, [record]);
  }
  return [...projects.values()];
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
