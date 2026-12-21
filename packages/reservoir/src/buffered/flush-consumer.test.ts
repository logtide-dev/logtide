import { describe, it, expect, vi } from 'vitest';
import { FlushConsumer } from './flush-consumer.js';
import { InMemoryTransport } from './transports/in-memory.js';
import { CircuitBreaker } from './circuit-breaker.js';
import { BufferMetrics } from './metrics.js';
import type { StorageEngine } from '../core/storage-engine.js';
import type { BufferRecord, FlushLogger, LostRecords } from './types.js';
import { DEFAULT_BREAKER, DEFAULT_FLUSH, DEFAULT_RETRY } from './types.js';

function mockEngine(): StorageEngine {
  const e: Partial<StorageEngine> = {
    ingest: vi.fn().mockResolvedValue({ inserted: 0 }),
    ingestSpans: vi.fn().mockResolvedValue({ inserted: 0 }),
    ingestMetrics: vi.fn().mockResolvedValue({ inserted: 0 }),
  };
  return e as StorageEngine;
}

function record(kind: 'log' | 'span' | 'metric', projectId = 'p'): BufferRecord {
  return {
    kind,
    projectId,
    payload: { foo: 'bar' } as unknown as BufferRecord['payload'],
    enqueuedAt: Date.now(),
  };
}

describe('FlushConsumer', () => {
  it('calls engine.ingest on a log batch and acks on success', async () => {
    const transport = new InMemoryTransport({ shards: 1 });
    await transport.start();
    const engine = mockEngine();
    const metrics = new BufferMetrics();
    const breaker = new CircuitBreaker(DEFAULT_BREAKER, transport);
    const consumer = new FlushConsumer(0, transport, engine, DEFAULT_FLUSH, DEFAULT_RETRY, metrics, breaker);

    await transport.enqueueMany([record('log'), record('log'), record('log')]);

    const ac = new AbortController();
    const run = consumer.run(ac.signal);
    await new Promise((r) => setTimeout(r, 200));
    ac.abort();
    await run;

    expect(engine.ingest).toHaveBeenCalledTimes(1);
    const stats = await transport.getStats();
    expect(stats.pendingRecords).toBe(0);
    expect(stats.inflightRecords).toBe(0);
  });

  it('groups mixed-kind batch into 3 engine calls', async () => {
    const transport = new InMemoryTransport({ shards: 1 });
    await transport.start();
    const engine = mockEngine();
    const metrics = new BufferMetrics();
    const breaker = new CircuitBreaker(DEFAULT_BREAKER, transport);
    const consumer = new FlushConsumer(0, transport, engine, DEFAULT_FLUSH, DEFAULT_RETRY, metrics, breaker);

    await transport.enqueueMany([record('log'), record('span'), record('metric'), record('log')]);

    const ac = new AbortController();
    const run = consumer.run(ac.signal);
    await new Promise((r) => setTimeout(r, 200));
    ac.abort();
    await run;

    expect(engine.ingest).toHaveBeenCalledTimes(1);
    expect(engine.ingestSpans).toHaveBeenCalledTimes(1);
    expect(engine.ingestMetrics).toHaveBeenCalledTimes(1);
  });

  it('retries on failure then DLQs after maxAttempts', async () => {
    const transport = new InMemoryTransport({ shards: 1, inflightTimeoutMs: 50 });
    await transport.start();
    const engine = mockEngine();
    (engine.ingest as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('boom'));
    const metrics = new BufferMetrics();
    const breaker = new CircuitBreaker(DEFAULT_BREAKER, transport);
    const retry = { ...DEFAULT_RETRY, maxAttempts: 3, baseDelayMs: 10 };
    const consumer = new FlushConsumer(0, transport, engine, DEFAULT_FLUSH, retry, metrics, breaker);

    await transport.enqueue(record('log'));

    const ac = new AbortController();
    const run = consumer.run(ac.signal);
    await new Promise((r) => setTimeout(r, 800));
    ac.abort();
    await run;

    const stats = await transport.getStats();
    expect(stats.dlqRecords).toBe(1);
    expect(stats.pendingRecords).toBe(0);
  });

  it('aborts cleanly when signal triggers', async () => {
    const transport = new InMemoryTransport({ shards: 1 });
    await transport.start();
    const engine = mockEngine();
    const metrics = new BufferMetrics();
    const breaker = new CircuitBreaker(DEFAULT_BREAKER, transport);
    const consumer = new FlushConsumer(0, transport, engine, DEFAULT_FLUSH, DEFAULT_RETRY, metrics, breaker);

    const ac = new AbortController();
    const run = consumer.run(ac.signal);
    setTimeout(() => ac.abort(), 50);
    await expect(run).resolves.toBeUndefined();
  });

  it('on partial failure records success for the landed kind and failure for the broken one', async () => {
    const transport = new InMemoryTransport({ shards: 1, inflightTimeoutMs: 50 });
    await transport.start();
    const engine = mockEngine();
    (engine.ingestSpans as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('spans down'));
    const metrics = new BufferMetrics();
    const successSpy = vi.spyOn(metrics, 'observeFlushSuccess');
    const failureSpy = vi.spyOn(metrics, 'observeFlushFailure');
    const breaker = new CircuitBreaker(DEFAULT_BREAKER, transport);
    const retry = { ...DEFAULT_RETRY, maxAttempts: 1, baseDelayMs: 5 };
    const consumer = new FlushConsumer(0, transport, engine, DEFAULT_FLUSH, retry, metrics, breaker);

    await transport.enqueueMany([record('log'), record('span')]);

    const ac = new AbortController();
    const run = consumer.run(ac.signal);
    await new Promise((r) => setTimeout(r, 400));
    ac.abort();
    await run;

    expect(engine.ingest).toHaveBeenCalled();
    expect(engine.ingestSpans).toHaveBeenCalled();
    expect(successSpy).toHaveBeenCalledWith('log', 0, 1, expect.any(Number));
    expect(failureSpy).toHaveBeenCalledWith('span', 0, expect.any(Error));
    expect(successSpy).not.toHaveBeenCalledWith('span', expect.anything(), expect.anything(), expect.anything());
  });

  it('DLQs only the failed kinds on retry exhaustion', async () => {
    const transport = new InMemoryTransport({ shards: 1, inflightTimeoutMs: 50 });
    await transport.start();
    const engine = mockEngine();
    (engine.ingestSpans as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('spans down'));
    const metrics = new BufferMetrics();
    const dlqSpy = vi.spyOn(metrics, 'recordDlq');
    const breaker = new CircuitBreaker(DEFAULT_BREAKER, transport);
    const retry = { ...DEFAULT_RETRY, maxAttempts: 1, baseDelayMs: 5 };
    const consumer = new FlushConsumer(0, transport, engine, DEFAULT_FLUSH, retry, metrics, breaker);

    await transport.enqueueMany([record('log'), record('span')]);

    const ac = new AbortController();
    const run = consumer.run(ac.signal);
    await new Promise((r) => setTimeout(r, 400));
    ac.abort();
    await run;

    const spanDlqs = dlqSpy.mock.calls.filter((c) => c[0] === 'span');
    const logDlqs = dlqSpy.mock.calls.filter((c) => c[0] === 'log');
    expect(spanDlqs.length).toBeGreaterThan(0);
    expect(logDlqs.length).toBe(0);
  });

  describe('engines that report a failure in the result', () => {
    async function flush(
      records: BufferRecord[],
      ingest: (rows: unknown[]) => unknown,
      opts: { maxAttempts?: number; waitMs?: number; onLost?: (lost: LostRecords) => void } = {},
    ) {
      const transport = new InMemoryTransport({ shards: 1, inflightTimeoutMs: 50 });
      await transport.start();
      const engine = mockEngine();
      const write = vi.mocked(engine.ingest).mockImplementation((async (rows: unknown[]) => ingest(rows)) as never);
      const breaker = new CircuitBreaker(DEFAULT_BREAKER, transport);
      const nack = vi.spyOn(transport, 'nack');
      const failure = vi.spyOn(breaker, 'recordFailure');
      const logger = { warn: vi.fn(), error: vi.fn() };
      const retry = { ...DEFAULT_RETRY, maxAttempts: opts.maxAttempts ?? 3, baseDelayMs: 5 };
      const consumer = new FlushConsumer(0, transport, engine, DEFAULT_FLUSH, retry, new BufferMetrics(), breaker, logger, opts.onLost);
      await transport.enqueueMany(records);
      const ac = new AbortController();
      const run = consumer.run(ac.signal);
      await new Promise((r) => setTimeout(r, opts.waitMs ?? 500));
      ac.abort();
      await run;
      return { write, nack, failure, engine, logger, stats: await transport.getStats() };
    }
    const down = (rows: unknown[]) => ({ ingested: 0, failed: rows.length, durationMs: 1, errors: [{ index: 0, error: 'secret', code: '57P01' }] });

    it('tries again and keeps the records in the DLQ in the end', async () => {
      const { write, failure, stats, logger } = await flush([record('log'), record('log')], down);
      expect(write).toHaveBeenCalledTimes(3);
      expect(failure).toHaveBeenCalledTimes(3);
      expect(stats).toMatchObject({ pendingRecords: 0, inflightRecords: 0, dlqRecords: 2 });
      expect(String(logger.warn.mock.calls[0][1].err)).toBe('Error: storage error 57P01');
    });

    it('stores the records when the engine is back', async () => {
      let calls = 0;
      const { write, stats } = await flush([record('log')], (rows) =>
        ++calls === 1 ? down(rows) : { ingested: rows.length, failed: 0, durationMs: 1 },
      );
      expect(write).toHaveBeenCalledTimes(2);
      expect(stats).toMatchObject({ pendingRecords: 0, inflightRecords: 0, dlqRecords: 0 });
    });

    it.each([true, false])('does not write the stored records again when a part is left out (refused: %s)', async (refused) => {
      const records = [record('log', 'a'), record('log', 'b'), record('span'), record('log', 'c')];
      const { write, nack, failure, engine, stats } = await flush(records, (rows) => ({
        ingested: rows.length - 1, failed: 1, durationMs: 1, unstored: [{ index: 1, refused }],
      }));
      expect(write).toHaveBeenCalledTimes(1);
      expect(engine.ingestSpans).toHaveBeenCalledTimes(1);
      expect(failure).not.toHaveBeenCalled();
      expect(nack.mock.calls[0][0].records).toEqual([records[1]]);
      expect(stats).toMatchObject({ pendingRecords: 0, inflightRecords: 0, dlqRecords: 1 });
    });

    it('before it gives up it writes each project alone, and says what is lost', async () => {
      const lost: unknown[] = [];
      const records = ['gone', 'fine', 'gone', 'other'].map((project) => record('log', project));
      const { write, stats } = await flush(
        records,
        (rows) => (rows.some((row) => row === records[0].payload || row === records[2].payload) ? down(rows) : { ingested: rows.length, failed: 0, durationMs: 1 }),
        { onLost: (l) => lost.push(l) },
      );
      // Three attempts with all of them, then one per project.
      expect(write.mock.calls.map(([rows]) => (rows as unknown[]).length)).toEqual([4, 4, 4, 2, 1, 1]);
      expect(stats).toMatchObject({ pendingRecords: 0, inflightRecords: 0, dlqRecords: 2 });
      expect(lost).toEqual([{ kind: 'log', projectId: 'gone', reason: 'unavailable', count: 2 }]);
    });

    it('goes on looking, project by project, for the rows a search did not get to', async () => {
      const lost: unknown[] = [];
      const bad = Array.from({ length: 5 }, () => record('log', 'bad'));
      const good = Array.from({ length: 3 }, () => record('log', 'good'));
      const isBad = new Set<unknown>(bad.map((r) => r.payload));
      // An engine that tells two refused rows apart per write, and leaves what comes after them.
      const { write, stats } = await flush([...bad, ...good], (rows) => {
        const unstored: any[] = [];
        rows.forEach((row, index) => {
          if (unstored.length >= 2) unstored.push({ index, refused: false, reason: 'unsearched' });
          else if (isBad.has(row)) unstored.push({ index, refused: true });
        });
        return { ingested: rows.length - unstored.length, failed: unstored.length, durationMs: 1, unstored };
      }, { onLost: (l) => lost.push(l) });
      expect(write.mock.calls.map(([rows]) => (rows as unknown[]).length)).toEqual([8, 3, 1, 3]);
      expect(stats).toMatchObject({ pendingRecords: 0, inflightRecords: 0, dlqRecords: 5 });
      expect(lost).toEqual([{ kind: 'log', projectId: 'bad', reason: 'refused', count: 5 }]);
    });

    it('goes on after a batch the transport could not settle', async () => {
      const transport = new InMemoryTransport({ shards: 1, inflightTimeoutMs: 50 });
      await transport.start();
      vi.spyOn(transport, 'ack').mockRejectedValueOnce(new Error('redis gone'));
      const logger = { warn: vi.fn(), error: vi.fn() };
      const breaker = new CircuitBreaker(DEFAULT_BREAKER, transport);
      const consumer = new FlushConsumer(0, transport, mockEngine(), DEFAULT_FLUSH, DEFAULT_RETRY, new BufferMetrics(), breaker, logger);
      await transport.enqueue(record('log'));
      const ac = new AbortController();
      const run = consumer.run(ac.signal);
      await new Promise((r) => setTimeout(r, 500));
      ac.abort();
      await run;
      expect(await transport.getStats()).toMatchObject({ pendingRecords: 0, inflightRecords: 0 });
    });
  });

  it('uses injected logger for dequeue errors', async () => {
    const transport = new InMemoryTransport({ shards: 1 });
    await transport.start();
    const brokenTransport = new Proxy(transport, {
      get(target, prop, receiver) {
        if (prop === 'dequeue') {
          return () => Promise.reject(new Error('dequeue boom'));
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const engine = mockEngine();
    const metrics = new BufferMetrics();
    const breaker = new CircuitBreaker(DEFAULT_BREAKER, transport);
    const logger: FlushLogger = {
      warn: vi.fn(),
      error: vi.fn(),
    };
    const consumer = new FlushConsumer(
      0,
      brokenTransport,
      engine,
      DEFAULT_FLUSH,
      DEFAULT_RETRY,
      metrics,
      breaker,
      logger,
    );

    const ac = new AbortController();
    const run = consumer.run(ac.signal);
    await new Promise((r) => setTimeout(r, 200));
    ac.abort();
    await run;

    expect(logger.warn).toHaveBeenCalled();
    const firstCall = (logger.warn as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(String(firstCall[0])).toContain('dequeue error');
  });

  it('falls back to console.warn when no logger is injected', async () => {
    const transport = new InMemoryTransport({ shards: 1 });
    await transport.start();
    const brokenTransport = new Proxy(transport, {
      get(target, prop, receiver) {
        if (prop === 'dequeue') {
          return () => Promise.reject(new Error('dequeue boom'));
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const engine = mockEngine();
    const metrics = new BufferMetrics();
    const breaker = new CircuitBreaker(DEFAULT_BREAKER, transport);
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const consumer = new FlushConsumer(
      0,
      brokenTransport,
      engine,
      DEFAULT_FLUSH,
      DEFAULT_RETRY,
      metrics,
      breaker,
    );

    const ac = new AbortController();
    const run = consumer.run(ac.signal);
    await new Promise((r) => setTimeout(r, 150));
    ac.abort();
    await run;

    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
