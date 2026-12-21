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
  RetryConfig,
} from './types.js';
import { defaultFlushLogger } from './types.js';
import type { CircuitBreaker } from './circuit-breaker.js';
import type { BufferMetrics } from './metrics.js';

const KINDS: readonly BufferRecordKind[] = ['log', 'span', 'metric'];

/** What became of the records of one kind. */
interface KindOutcome {
  kind: BufferRecordKind;
  records: BufferRecord[];
  /** Set when the write has to be made again as a whole. */
  error?: Error;
  /** Records left out of a write that stored the others: again, they would only store those twice. */
  left: BufferRecord[];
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
    const outcomes = await Promise.all(
      KINDS.map((kind) => this.write(kind, batch.records.filter((r) => r.kind === kind))),
    );
    const duration = Date.now() - started;

    const failed = outcomes.filter((o) => o.error);
    for (const { kind, records, left, error } of outcomes) {
      if (error) this.metrics.observeFlushFailure(kind, this.shardId, error);
      else if (records.length > left.length)
        this.metrics.observeFlushSuccess(kind, this.shardId, records.length - left.length, duration);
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

    if (batch.attempt >= this.retryConfig.maxAttempts) {
      // only what never made it to storage.
      const lost = outcomes.flatMap((o) => (o.error ? o.records : o.left));
      await this.toDlq(batch, lost, String(firstErr));
    } else {
      // no ack: the whole batch is redelivered because BufferTransport does not
      // support partial acks. the succeeded kinds are re-ingested then; storage
      // engines tolerate the rare duplicate for observability workloads.
      await sleep(jitteredBackoff(this.retryConfig.baseDelayMs, batch.attempt));
    }
  }

  /** Engines report a failed write in the result as well as by rejecting. */
  private async write(kind: BufferRecordKind, records: BufferRecord[]): Promise<KindOutcome> {
    if (records.length === 0) return { kind, records, left: [] };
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
        return { kind, records, left: [], error: new Error(code ? `storage error ${code}` : error ?? 'not stored') };
      }
      return { kind, records, left: (result.unstored ?? []).map((row) => records[row.index]) };
    } catch (err) {
      return { kind, records, left: [], error: err instanceof Error ? err : new Error(String(err)) };
    }
  }

  /** Ends the batch, keeping `records` of it in the DLQ. */
  private async toDlq(batch: BufferBatch, records: BufferRecord[], reason: string): Promise<void> {
    await this.transport.nack({ ...batch, records }, reason, batch.attempt);
    for (const kind of KINDS) {
      const n = records.filter((r) => r.kind === kind).length;
      if (n > 0) this.metrics.recordDlq(kind, this.shardId, n);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
