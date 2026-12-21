import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TracesService } from '../../../modules/traces/service.js';
import { createTestContext, createTestTrace, createTestSpan, createTestLog } from '../../helpers/index.js';
import { db } from '../../../database/index.js';
import { metering } from '../../../modules/metering/index.js';
import { piiMaskingService } from '../../../modules/pii-masking/service.js';
import type { TransformedSpan, AggregatedTrace } from '../../../modules/otlp/trace-transformer.js';
import { reservoir } from '../../../database/reservoir.js';
import crypto from 'crypto';

describe('TracesService', () => {
  let service: TracesService;
  let context: Awaited<ReturnType<typeof createTestContext>>;

  beforeEach(async () => {
    service = new TracesService();
    context = await createTestContext();
  });

  // ==========================================================================
  // ingestSpans
  // ==========================================================================
  describe('ingestSpans', () => {
    it('should return 0 for empty spans array', async () => {
      const result = await service.ingestSpans(
        [],
        new Map(),
        context.project.id,
        context.organization.id
      );

      expect(result).toEqual({ stored: 0, maskingDropped: 0, storageRejected: 0, idTaken: 0, sampledOut: 0 });
    });

    it('should ingest a single span', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const spanId = crypto.randomBytes(8).toString('hex');
      const now = new Date();

      const spans: TransformedSpan[] = [
        {
          trace_id: traceId,
          span_id: spanId,
          service_name: 'test-service',
          operation_name: 'test-operation',
          start_time: now.toISOString(),
          end_time: new Date(now.getTime() + 100).toISOString(),
          duration_ms: 100,
        },
      ];

      const traces = new Map<string, AggregatedTrace>();
      traces.set(traceId, {
        trace_id: traceId,
        service_name: 'test-service',
        root_service_name: 'test-service',
        root_operation_name: 'test-operation',
        start_time: now.toISOString(),
        end_time: new Date(now.getTime() + 100).toISOString(),
        duration_ms: 100,
        span_count: 1,
        error: false,
      });

      const result = await service.ingestSpans(
        spans,
        traces,
        context.project.id,
        context.organization.id
      );

      expect(result.stored).toBe(1);

      // Verify span was stored
      const storedSpan = await db
        .selectFrom('spans')
        .selectAll()
        .where('span_id', '=', spanId)
        .executeTakeFirst();

      expect(storedSpan).toBeDefined();
      expect(storedSpan?.trace_id).toBe(traceId);
      expect(storedSpan?.service_name).toBe('test-service');
    });

    it('should ingest multiple spans with JSONB attributes', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();
      const parentSpanId = crypto.randomBytes(8).toString('hex');

      const spans: TransformedSpan[] = [
        {
          trace_id: traceId,
          span_id: parentSpanId,
          service_name: 'api-gateway',
          operation_name: 'HTTP GET /users',
          start_time: now.toISOString(),
          end_time: new Date(now.getTime() + 50).toISOString(),
          duration_ms: 50,
          kind: 'SERVER',
          status_code: 'OK',
          attributes: { 'http.method': 'GET', 'http.url': '/users' },
          events: [{ name: 'event1', time: now.toISOString() }],
          links: [{ trace_id: 'linked-trace', span_id: 'linked-span' }],
          resource_attributes: { 'host.name': 'server-1' },
        },
        {
          trace_id: traceId,
          span_id: crypto.randomBytes(8).toString('hex'),
          parent_span_id: parentSpanId,
          service_name: 'user-service',
          operation_name: 'findAll',
          start_time: new Date(now.getTime() + 10).toISOString(),
          end_time: new Date(now.getTime() + 40).toISOString(),
          duration_ms: 30,
          kind: 'INTERNAL',
        },
      ];

      const traces = new Map<string, AggregatedTrace>();
      traces.set(traceId, {
        trace_id: traceId,
        service_name: 'api-gateway',
        start_time: now.toISOString(),
        end_time: new Date(now.getTime() + 50).toISOString(),
        duration_ms: 50,
        span_count: 2,
        error: false,
      });

      const result = await service.ingestSpans(
        spans,
        traces,
        context.project.id,
        context.organization.id
      );

      expect(result.stored).toBe(2);

      // Verify attributes were stored as JSONB
      const storedSpan = await db
        .selectFrom('spans')
        .selectAll()
        .where('trace_id', '=', traceId)
        .where('service_name', '=', 'api-gateway')
        .executeTakeFirst();

      expect(storedSpan?.attributes).toEqual({ 'http.method': 'GET', 'http.url': '/users' });
      expect(storedSpan?.events).toEqual([{ name: 'event1', time: now.toISOString() }]);
    });

    it('should create a new trace record', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();

      const spans: TransformedSpan[] = [
        {
          trace_id: traceId,
          span_id: crypto.randomBytes(8).toString('hex'),
          service_name: 'root-service',
          operation_name: 'root-op',
          start_time: now.toISOString(),
          end_time: new Date(now.getTime() + 100).toISOString(),
          duration_ms: 100,
        },
      ];

      const traces = new Map<string, AggregatedTrace>();
      traces.set(traceId, {
        trace_id: traceId,
        service_name: 'root-service',
        root_service_name: 'root-service',
        root_operation_name: 'root-op',
        start_time: now.toISOString(),
        end_time: new Date(now.getTime() + 100).toISOString(),
        duration_ms: 100,
        span_count: 1,
        error: false,
      });

      await service.ingestSpans(spans, traces, context.project.id, context.organization.id);

      const storedTrace = await db
        .selectFrom('traces')
        .selectAll()
        .where('trace_id', '=', traceId)
        .executeTakeFirst();

      expect(storedTrace).toBeDefined();
      expect(storedTrace?.service_name).toBe('root-service');
      expect(storedTrace?.root_service_name).toBe('root-service');
      expect(storedTrace?.span_count).toBe(1);
    });

    it('should update existing trace record with new spans', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();

      // First batch - create initial trace
      const spans1: TransformedSpan[] = [
        {
          trace_id: traceId,
          span_id: crypto.randomBytes(8).toString('hex'),
          service_name: 'service-a',
          operation_name: 'op-a',
          start_time: now.toISOString(),
          end_time: new Date(now.getTime() + 50).toISOString(),
          duration_ms: 50,
        },
      ];

      const traces1 = new Map<string, AggregatedTrace>();
      traces1.set(traceId, {
        trace_id: traceId,
        service_name: 'service-a',
        start_time: now.toISOString(),
        end_time: new Date(now.getTime() + 50).toISOString(),
        duration_ms: 50,
        span_count: 1,
        error: false,
      });

      await service.ingestSpans(spans1, traces1, context.project.id, context.organization.id);

      // Second batch - update trace with more spans
      const spans2: TransformedSpan[] = [
        {
          trace_id: traceId,
          span_id: crypto.randomBytes(8).toString('hex'),
          service_name: 'service-b',
          operation_name: 'op-b',
          start_time: new Date(now.getTime() + 60).toISOString(),
          end_time: new Date(now.getTime() + 150).toISOString(),
          duration_ms: 90,
          status_code: 'ERROR',
        },
      ];

      const traces2 = new Map<string, AggregatedTrace>();
      traces2.set(traceId, {
        trace_id: traceId,
        service_name: 'service-b',
        start_time: new Date(now.getTime() + 60).toISOString(),
        end_time: new Date(now.getTime() + 150).toISOString(),
        duration_ms: 90,
        span_count: 1,
        error: true,
      });

      await service.ingestSpans(spans2, traces2, context.project.id, context.organization.id);

      const storedTrace = await db
        .selectFrom('traces')
        .selectAll()
        .where('trace_id', '=', traceId)
        .executeTakeFirst();

      expect(storedTrace?.span_count).toBe(2);
      expect(storedTrace?.error).toBe(true);
      // Duration should be from earliest start to latest end
      expect(storedTrace?.duration_ms).toBe(150);
    });

    it('writes every trace summary of a request in one reservoir call (#309)', async () => {
      const now = Date.now();
      const spans: TransformedSpan[] = [];
      const traces = new Map<string, AggregatedTrace>();
      for (let i = 0; i < 3; i++) {
        const traceId = crypto.randomBytes(16).toString('hex');
        const start = new Date(now + i).toISOString();
        const end = new Date(now + i + 20).toISOString();
        spans.push({ trace_id: traceId, span_id: crypto.randomBytes(8).toString('hex'), service_name: 'api', operation_name: 'GET /', start_time: start, end_time: end, duration_ms: 20 });
        traces.set(traceId, { trace_id: traceId, service_name: 'api', root_service_name: 'api', root_operation_name: 'GET /', start_time: start, end_time: end, duration_ms: 20, span_count: 1, error: false });
      }
      const batch = vi.spyOn(reservoir, 'upsertTraces');
      const single = vi.spyOn(reservoir, 'upsertTrace');

      await service.ingestSpans(spans, traces, context.project.id, context.organization.id);

      expect(batch).toHaveBeenCalledTimes(1);
      expect(batch.mock.calls[0][0]).toHaveLength(3);
      expect(single).not.toHaveBeenCalled();
      const stored = await db.selectFrom('traces').select('trace_id').where('trace_id', 'in', [...traces.keys()]).execute();
      expect(stored).toHaveLength(3);
      batch.mockRestore();
      single.mockRestore();
    });

    it('keeps the root operation when a later request carries only a child span', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = Date.now();
      const iso = (ms: number) => new Date(now + ms).toISOString();
      const rootSpanId = crypto.randomBytes(8).toString('hex');

      await service.ingestSpans(
        [{ trace_id: traceId, span_id: rootSpanId, service_name: 'api', operation_name: 'POST /orders', start_time: iso(0), end_time: iso(500), duration_ms: 500 }],
        new Map([[traceId, { trace_id: traceId, service_name: 'api', root_service_name: 'api', root_operation_name: 'POST /orders', start_time: iso(0), end_time: iso(500), duration_ms: 500, span_count: 1, error: false }]]),
        context.project.id, context.organization.id,
      );
      await service.ingestSpans(
        [{ trace_id: traceId, span_id: crypto.randomBytes(8).toString('hex'), parent_span_id: rootSpanId, service_name: 'worker', operation_name: 'queue.publish', start_time: iso(400), end_time: iso(900), duration_ms: 500 }],
        new Map([[traceId, { trace_id: traceId, service_name: 'worker', start_time: iso(400), end_time: iso(900), duration_ms: 500, span_count: 1, error: false }]]),
        context.project.id, context.organization.id,
      );

      const stored = await db.selectFrom('traces').selectAll().where('trace_id', '=', traceId).executeTakeFirst();
      expect(stored).toMatchObject({ root_service_name: 'api', root_operation_name: 'POST /orders', span_count: 2, duration_ms: 900 });
    });
  });

  // ==========================================================================
  // ingestSpans - clock skew detection (span-metric-skew)
  // ==========================================================================
  describe('ingestSpans clock skew detection', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('counts a span whose end_time is far in the past', async () => {
      const recordSpy = vi.spyOn(metering, 'record');

      const traceId = crypto.randomBytes(16).toString('hex');
      const skewedEnd = new Date(Date.now() - 27 * 60 * 60 * 1000);

      const spans: TransformedSpan[] = [
        {
          trace_id: traceId,
          span_id: crypto.randomBytes(8).toString('hex'),
          service_name: 'skewed-service',
          operation_name: 'skewed-op',
          start_time: new Date(skewedEnd.getTime() - 50).toISOString(),
          end_time: skewedEnd.toISOString(),
          duration_ms: 50,
        },
      ];

      const result = await service.ingestSpans(
        spans,
        new Map(),
        context.project.id,
        context.organization.id,
      );

      expect(result.stored).toBe(1);

      const skewCall = recordSpy.mock.calls.find(
        ([e]) => e.type === 'ingestion.span_timestamp_skew',
      );
      expect(skewCall).toBeDefined();
      expect(skewCall![0].quantity).toBe(1);
      expect(skewCall![0].organizationId).toBe(context.organization.id);
      expect(skewCall![0].projectId).toBe(context.project.id);
      expect((skewCall![0].metadata as { maxPastMs: number }).maxPastMs).toBeGreaterThan(
        24 * 60 * 60 * 1000,
      );

      // The skewed span is still written, not rejected.
      const storedSpan = await db
        .selectFrom('spans')
        .selectAll()
        .where('span_id', '=', spans[0].span_id)
        .executeTakeFirst();
      expect(storedSpan).toBeDefined();
    });

    it('counts a span whose end_time is far in the future', async () => {
      const recordSpy = vi.spyOn(metering, 'record');

      const traceId = crypto.randomBytes(16).toString('hex');
      const futureEnd = new Date(Date.now() + 60 * 60 * 1000);

      const spans: TransformedSpan[] = [
        {
          trace_id: traceId,
          span_id: crypto.randomBytes(8).toString('hex'),
          service_name: 'future-service',
          operation_name: 'future-op',
          start_time: new Date(futureEnd.getTime() - 50).toISOString(),
          end_time: futureEnd.toISOString(),
          duration_ms: 50,
        },
      ];

      const result = await service.ingestSpans(
        spans,
        new Map(),
        context.project.id,
        context.organization.id,
      );

      expect(result.stored).toBe(1);

      const skewCall = recordSpy.mock.calls.find(
        ([e]) => e.type === 'ingestion.span_timestamp_skew',
      );
      expect(skewCall).toBeDefined();
      expect(skewCall![0].quantity).toBe(1);
      expect((skewCall![0].metadata as { maxFutureMs: number }).maxFutureMs).toBeGreaterThan(
        5 * 60 * 1000,
      );
    });

    it('does not count a long-running span (old start_time, fresh end_time)', async () => {
      const recordSpy = vi.spyOn(metering, 'record');

      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();
      const oldStart = new Date(now.getTime() - 27 * 60 * 60 * 1000);

      const spans: TransformedSpan[] = [
        {
          trace_id: traceId,
          span_id: crypto.randomBytes(8).toString('hex'),
          service_name: 'batch-job',
          operation_name: 'long-running-op',
          start_time: oldStart.toISOString(),
          end_time: now.toISOString(),
          duration_ms: now.getTime() - oldStart.getTime(),
        },
      ];

      const result = await service.ingestSpans(
        spans,
        new Map(),
        context.project.id,
        context.organization.id,
      );

      expect(result.stored).toBe(1);

      expect(
        recordSpy.mock.calls.find(([e]) => e.type === 'ingestion.span_timestamp_skew'),
      ).toBeUndefined();
    });

    it('does not count a span dropped by PII masking', async () => {
      vi.spyOn(piiMaskingService, 'maskSpanBatch').mockResolvedValue([0]);
      const recordSpy = vi.spyOn(metering, 'record');

      const traceId = crypto.randomBytes(16).toString('hex');
      const skewedEnd = new Date(Date.now() - 27 * 60 * 60 * 1000);

      const spans: TransformedSpan[] = [
        {
          trace_id: traceId,
          span_id: crypto.randomBytes(8).toString('hex'),
          service_name: 'masked-out-service',
          operation_name: 'masked-op',
          start_time: new Date(skewedEnd.getTime() - 50).toISOString(),
          end_time: skewedEnd.toISOString(),
          duration_ms: 50,
        },
      ];

      const result = await service.ingestSpans(
        spans,
        new Map(),
        context.project.id,
        context.organization.id,
      );

      // The masked-out span is dropped pre-storage, so nothing is ingested
      // and it must not be counted as skew either.
      expect(result).toEqual({ stored: 0, maskingDropped: 1, storageRejected: 0, idTaken: 0, sampledOut: 0 });
      expect(
        recordSpy.mock.calls.find(([e]) => e.type === 'ingestion.span_timestamp_skew'),
      ).toBeUndefined();
    });
  });

  // ==========================================================================
  // listTraces
  // ==========================================================================
  describe('listTraces', () => {
    it('should return empty list when no traces exist', async () => {
      const result = await service.listTraces({
        projectId: context.project.id,
      });

      expect(result.traces).toEqual([]);
      expect(result.total).toBe(0);
    });

    it('skipTotal returns the rows with no total, and asks storage not to count', async () => {
      await createTestTrace({ projectId: context.project.id, organizationId: context.organization.id, serviceName: 'tail-a' });
      await createTestTrace({ projectId: context.project.id, organizationId: context.organization.id, serviceName: 'tail-b' });
      const spy = vi.spyOn(reservoir, 'queryTraces');
      try {
        const skipped = await service.listTraces({ projectId: context.project.id, skipTotal: true });
        expect(spy.mock.calls[0][0]).toMatchObject({ skipTotal: true });
        expect(skipped.traces).toHaveLength(2);
        expect(skipped).not.toHaveProperty('total');
        expect(skipped.total).toBeUndefined();

        spy.mockClear();
        const counted = await service.listTraces({ projectId: context.project.id });
        expect(spy.mock.calls[0][0]).not.toHaveProperty('skipTotal');
        expect(counted.total).toBe(2);
      } finally {
        spy.mockRestore();
      }
    });

    it('should return traces for a project', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'my-service',
      });

      const result = await service.listTraces({
        projectId: context.project.id,
      });

      expect(result.traces).toHaveLength(1);
      expect(result.total).toBe(1);
      expect(result.traces[0].service_name).toBe('my-service');
    });

    it('should filter by service name', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'service-a',
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'service-b',
      });

      const result = await service.listTraces({
        projectId: context.project.id,
        service: 'service-a',
      });

      expect(result.traces).toHaveLength(1);
      expect(result.traces[0].service_name).toBe('service-a');
    });

    it('should filter by error status', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        error: false,
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        error: true,
      });

      const errorTraces = await service.listTraces({
        projectId: context.project.id,
        error: true,
      });

      expect(errorTraces.traces).toHaveLength(1);
      expect(errorTraces.traces[0].error).toBe(true);

      const successTraces = await service.listTraces({
        projectId: context.project.id,
        error: false,
      });

      expect(successTraces.traces).toHaveLength(1);
      expect(successTraces.traces[0].error).toBe(false);
    });

    it('should filter by time range', async () => {
      const now = new Date();
      const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);

      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        startTime: yesterday,
        serviceName: 'old-trace',
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        startTime: now,
        serviceName: 'current-trace',
      });

      const result = await service.listTraces({
        projectId: context.project.id,
        from: new Date(now.getTime() - 1000),
        to: tomorrow,
      });

      expect(result.traces).toHaveLength(1);
      expect(result.traces[0].service_name).toBe('current-trace');
    });

    it('should paginate results', async () => {
      for (let i = 0; i < 5; i++) {
        await createTestTrace({
          projectId: context.project.id,
          organizationId: context.organization.id,
          serviceName: `service-${i}`,
        });
      }

      const page1 = await service.listTraces({
        projectId: context.project.id,
        limit: 2,
        offset: 0,
      });

      expect(page1.traces).toHaveLength(2);
      expect(page1.total).toBe(5);

      const page2 = await service.listTraces({
        projectId: context.project.id,
        limit: 2,
        offset: 2,
      });

      expect(page2.traces).toHaveLength(2);
      expect(page2.total).toBe(5);

      const page3 = await service.listTraces({
        projectId: context.project.id,
        limit: 2,
        offset: 4,
      });

      expect(page3.traces).toHaveLength(1);
    });

    it('should use default limit of 50', async () => {
      const result = await service.listTraces({
        projectId: context.project.id,
      });

      // Even if no traces, should not throw
      expect(result).toBeDefined();
    });
  });

  // ==========================================================================
  // getTrace
  // ==========================================================================
  describe('getTrace', () => {
    it('should return null for non-existent trace', async () => {
      const result = await service.getTrace('non-existent-id', context.project.id);

      expect(result).toBeNull();
    });

    it('should return trace by ID', async () => {
      const trace = await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'my-service',
        rootOperationName: 'my-operation',
      });

      const result = await service.getTrace(trace.trace_id, context.project.id);

      expect(result).toBeDefined();
      expect(result?.trace_id).toBe(trace.trace_id);
      expect(result?.service_name).toBe('my-service');
      expect(result?.root_operation_name).toBe('my-operation');
    });

    it('should not return trace from different project', async () => {
      const otherContext = await createTestContext();

      const trace = await createTestTrace({
        projectId: otherContext.project.id,
        organizationId: otherContext.organization.id,
      });

      const result = await service.getTrace(trace.trace_id, context.project.id);

      expect(result).toBeNull();
    });
  });

  // ==========================================================================
  // getTraceSpans
  // ==========================================================================
  describe('getTraceSpans', () => {
    it('should return empty array for non-existent trace', async () => {
      const result = await service.getTraceSpans('non-existent', context.project.id);

      expect(result).toEqual([]);
    });

    it('should return spans for a trace ordered by start_time', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();

      // Create spans in reverse order
      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        startTime: new Date(now.getTime() + 100),
        operationName: 'second',
      });
      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        startTime: now,
        operationName: 'first',
      });

      const result = await service.getTraceSpans(traceId, context.project.id);

      expect(result).toHaveLength(2);
      expect(result[0].operation_name).toBe('first');
      expect(result[1].operation_name).toBe('second');
    });

    it('should return full span details including attributes', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');

      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        kind: 'SERVER',
        statusCode: 'OK',
        attributes: { 'http.status': 200 },
        events: [{ name: 'start' }],
      });

      const result = await service.getTraceSpans(traceId, context.project.id);

      expect(result).toHaveLength(1);
      expect(result[0].kind).toBe('SERVER');
      expect(result[0].status_code).toBe('OK');
      expect(result[0].attributes).toEqual({ 'http.status': 200 });
      expect(result[0].events).toEqual([{ name: 'start' }]);
    });
  });

  // ==========================================================================
  // getServices
  // ==========================================================================
  describe('getServices', () => {
    it('should return empty array when no traces exist', async () => {
      const result = await service.getServices(context.project.id);

      expect(result).toEqual([]);
    });

    it('should return unique service names', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'service-b',
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'service-a',
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'service-a', // Duplicate
      });

      const result = await service.getServices(context.project.id);

      expect(result).toHaveLength(2);
      expect(result).toEqual(['service-a', 'service-b']); // Sorted
    });
  });

  // ==========================================================================
  // getServiceDependencies
  // ==========================================================================
  describe('getServiceDependencies', () => {
    it('should return empty graph when no spans exist', async () => {
      const result = await service.getServiceDependencies(context.project.id);

      expect(result.nodes).toEqual([]);
      expect(result.edges).toEqual([]);
    });

    it('should return service dependencies based on parent-child spans', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();

      // Create parent span (api-gateway)
      const parentSpan = await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        spanId: 'parent-span-id',
        serviceName: 'api-gateway',
        startTime: now,
      });

      // Create child span (user-service) - different service
      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        parentSpanId: parentSpan.span_id,
        serviceName: 'user-service',
        startTime: new Date(now.getTime() + 10),
      });

      const result = await service.getServiceDependencies(context.project.id);

      expect(result.nodes).toHaveLength(2);
      expect(result.edges).toHaveLength(1);
      expect(result.edges[0]).toEqual({
        source: 'api-gateway',
        target: 'user-service',
        callCount: 1,
      });
    });

    it('should aggregate call counts', async () => {
      const now = new Date();

      // Create multiple traces with same dependency pattern
      for (let i = 0; i < 3; i++) {
        const traceId = crypto.randomBytes(16).toString('hex');

        const parent = await createTestSpan({
          projectId: context.project.id,
          organizationId: context.organization.id,
          traceId,
          spanId: `parent-${i}`,
          serviceName: 'frontend',
          startTime: now,
        });

        await createTestSpan({
          projectId: context.project.id,
          organizationId: context.organization.id,
          traceId,
          parentSpanId: parent.span_id,
          serviceName: 'backend',
          startTime: new Date(now.getTime() + 10),
        });
      }

      const result = await service.getServiceDependencies(context.project.id);

      expect(result.edges).toHaveLength(1);
      expect(result.edges[0].callCount).toBe(3);
    });

    it('should filter by time range', async () => {
      const now = new Date();
      const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);

      // Old dependency
      const oldTraceId = crypto.randomBytes(16).toString('hex');
      const oldParent = await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: oldTraceId,
        spanId: 'old-parent',
        serviceName: 'old-service-a',
        startTime: yesterday,
      });
      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: oldTraceId,
        parentSpanId: oldParent.span_id,
        serviceName: 'old-service-b',
        startTime: yesterday,
      });

      // Recent dependency
      const newTraceId = crypto.randomBytes(16).toString('hex');
      const newParent = await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: newTraceId,
        spanId: 'new-parent',
        serviceName: 'new-service-a',
        startTime: now,
      });
      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: newTraceId,
        parentSpanId: newParent.span_id,
        serviceName: 'new-service-b',
        startTime: now,
      });

      const result = await service.getServiceDependencies(
        context.project.id,
        new Date(now.getTime() - 1000),
        new Date(now.getTime() + 1000)
      );

      expect(result.edges).toHaveLength(1);
      expect(result.edges[0].source).toBe('new-service-a');
    });

    it('should handle from-only time filter', async () => {
      const result = await service.getServiceDependencies(
        context.project.id,
        new Date()
      );

      expect(result.nodes).toEqual([]);
      expect(result.edges).toEqual([]);
    });

    it('should handle to-only time filter', async () => {
      const result = await service.getServiceDependencies(
        context.project.id,
        undefined,
        new Date()
      );

      expect(result.nodes).toEqual([]);
      expect(result.edges).toEqual([]);
    });
  });

  // ==========================================================================
  // getStats
  // ==========================================================================
  describe('getStats', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('should return zeros when no traces exist', async () => {
      const result = await service.getStats(context.project.id);

      expect(result.total_traces).toBe(0);
      expect(result.total_spans).toBe(0);
      expect(result.avg_duration_ms).toBe(0);
      expect(result.max_duration_ms).toBe(0);
      expect(result.error_count).toBe(0);
      // Note: error_rate may be NaN or 0 when total_traces is 0 (division by zero)
      // The current implementation returns 0 for this case via the ternary check
      expect(Number.isNaN(result.error_rate) || result.error_rate === 0).toBe(true);
    });

    it('should calculate statistics correctly', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        durationMs: 100,
        spanCount: 5,
        error: false,
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        durationMs: 200,
        spanCount: 3,
        error: true,
      });

      const result = await service.getStats(context.project.id);

      expect(result.total_traces).toBe(2);
      expect(result.total_spans).toBe(8);
      expect(result.avg_duration_ms).toBe(150);
      expect(result.max_duration_ms).toBe(200);
      expect(result.error_count).toBe(1);
      expect(result.error_rate).toBe(0.5);
    });

    it('should filter by time range', async () => {
      const now = new Date();
      const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);

      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        startTime: yesterday,
        durationMs: 100,
        spanCount: 2,
      });
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        startTime: now,
        durationMs: 200,
        spanCount: 3,
      });

      const result = await service.getStats(
        context.project.id,
        new Date(now.getTime() - 1000),
        new Date(now.getTime() + 1000)
      );

      expect(result.total_traces).toBe(1);
      expect(result.total_spans).toBe(3);
      expect(result.avg_duration_ms).toBe(200);
    });

    it('applies the service filter to every stat card, not only p95', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
        serviceName: 'checkout',
        durationMs: 100,
        spanCount: 2,
        error: true,
      });
      for (let i = 0; i < 3; i++) {
        await createTestTrace({
          projectId: context.project.id,
          organizationId: context.organization.id,
          serviceName: 'catalog',
          durationMs: 50,
          spanCount: 4,
        });
      }

      const result = await service.getStats(context.project.id, undefined, undefined, { service: 'checkout' });

      expect(result.total_traces).toBe(1);
      expect(result.total_spans).toBe(2);
      expect(result.error_rate).toBe(1);
    });

    it('applies the operation filter to the base stats through the span match', async () => {
      const spy = vi.spyOn(reservoir, 'getTraceStats');
      await service.getStats(context.project.id, undefined, undefined, { service: 'checkout', operation: 'GET /x' });
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: context.project.id, serviceName: 'checkout', operation: 'GET /x' })
      );
    });

    it.each(['timescale', 'clickhouse', 'mongodb'] as const)(
      'on %s maps the engine totals and never loads trace records',
      async (engine) => {
        vi.spyOn(reservoir, 'getEngineType').mockReturnValue(engine);
        vi.spyOn(reservoir, 'getOperationStats').mockResolvedValue([]);
        const traceSpy = vi.spyOn(reservoir, 'queryTraces');
        const statsSpy = vi.spyOn(reservoir, 'getTraceStats').mockResolvedValue({
          total: 250_000, errorCount: 25_000, spanCount: 1_000_000, avgDurationMs: 602.5, maxDurationMs: 2000,
        });
        const from = new Date('2026-01-01T00:00:00Z');
        const to = new Date('2026-01-02T00:00:00Z');

        for (const filter of [{}, { operation: 'GET /x' }]) {
          statsSpy.mockClear();
          const result = await service.getStats(context.project.id, from, to, filter);
          expect(statsSpy).toHaveBeenCalledOnce();
          expect(statsSpy).toHaveBeenCalledWith(expect.objectContaining({ projectId: context.project.id, from, to }));
          // The rate is over every matching trace, not over an analyzed page.
          expect(result).toEqual({
            total_traces: 250_000,
            total_spans: 1_000_000,
            avg_duration_ms: 603,
            max_duration_ms: 2000,
            error_count: 25_000,
            error_rate: 0.1,
            p95_duration_ms: 0,
          });
        }
        expect(traceSpy).not.toHaveBeenCalled();
      },
    );

    it('should handle from-only filter', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
      });

      const result = await service.getStats(
        context.project.id,
        new Date(Date.now() - 10000)
      );

      expect(result.total_traces).toBe(1);
    });

    it('should handle to-only filter', async () => {
      await createTestTrace({
        projectId: context.project.id,
        organizationId: context.organization.id,
      });

      const result = await service.getStats(
        context.project.id,
        undefined,
        new Date(Date.now() + 10000)
      );

      expect(result.total_traces).toBe(1);
    });
  });

  // ==========================================================================
  // getEnrichedServiceDependencies
  // ==========================================================================
  describe('getEnrichedServiceDependencies', () => {
    it('should return empty graph when no data exists', async () => {
      const result = await service.getEnrichedServiceDependencies(context.project.id);

      expect(result.nodes).toEqual([]);
      expect(result.edges).toEqual([]);
    });

    it('should return enriched nodes from span dependencies', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();

      const parentSpan = await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        spanId: 'enriched-parent',
        serviceName: 'api-gateway',
        startTime: now,
      });

      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        parentSpanId: parentSpan.span_id,
        serviceName: 'user-service',
        startTime: new Date(now.getTime() + 10),
      });

      const result = await service.getEnrichedServiceDependencies(
        context.project.id,
        new Date(now.getTime() - 5000),
        new Date(now.getTime() + 5000),
      );

      expect(result.nodes).toHaveLength(2);
      expect(result.edges).toHaveLength(1);

      // Verify enriched node structure
      const gatewayNode = result.nodes.find((n) => n.name === 'api-gateway');
      expect(gatewayNode).toBeDefined();
      expect(gatewayNode?.id).toBe('api-gateway');
      expect(gatewayNode?.callCount).toBeGreaterThanOrEqual(0);
      expect(typeof gatewayNode?.errorRate).toBe('number');
      expect(typeof gatewayNode?.avgLatencyMs).toBe('number');
      expect(typeof gatewayNode?.totalCalls).toBe('number');

      // Verify edge has type 'span'
      expect(result.edges[0].type).toBe('span');
      expect(result.edges[0].source).toBe('api-gateway');
      expect(result.edges[0].target).toBe('user-service');
      expect(result.edges[0].callCount).toBe(1);
    });

    it('should include log co-occurrence edges when within 7-day range', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();

      // Create 2+ log pairs with the same trace_id across different services
      // (HAVING COUNT(*) >= 2 requires at least 2 co-occurrences)
      for (let i = 0; i < 2; i++) {
        await createTestLog({
          projectId: context.project.id,
          service: 'log-service-a',
          trace_id: traceId,
          time: new Date(now.getTime() + i),
        });
        await createTestLog({
          projectId: context.project.id,
          service: 'log-service-b',
          trace_id: traceId,
          time: new Date(now.getTime() + i + 1),
        });
      }

      const result = await service.getEnrichedServiceDependencies(
        context.project.id,
        new Date(now.getTime() - 5000),
        new Date(now.getTime() + 5000),
      );

      // Should have nodes for log-only services
      const logServiceA = result.nodes.find((n) => n.name === 'log-service-a');
      const logServiceB = result.nodes.find((n) => n.name === 'log-service-b');
      expect(logServiceA).toBeDefined();
      expect(logServiceB).toBeDefined();

      // Log-only services should have callCount 0
      expect(logServiceA?.callCount).toBe(0);

      // Should have a log_correlation edge
      const logEdge = result.edges.find((e) => e.type === 'log_correlation');
      expect(logEdge).toBeDefined();
      expect(logEdge?.callCount).toBeGreaterThanOrEqual(2);
    });

    it('should prioritize span edges over log co-occurrence edges', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();

      // Create span-based dependency: gateway → backend
      const parentSpan = await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        spanId: 'prio-parent',
        serviceName: 'gateway',
        startTime: now,
      });

      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        parentSpanId: parentSpan.span_id,
        serviceName: 'backend',
        startTime: new Date(now.getTime() + 10),
      });

      // Also create log co-occurrence for same service pair
      for (let i = 0; i < 3; i++) {
        await createTestLog({
          projectId: context.project.id,
          service: 'backend',
          trace_id: traceId,
          time: new Date(now.getTime() + i),
        });
        await createTestLog({
          projectId: context.project.id,
          service: 'gateway',
          trace_id: traceId,
          time: new Date(now.getTime() + i + 1),
        });
      }

      const result = await service.getEnrichedServiceDependencies(
        context.project.id,
        new Date(now.getTime() - 5000),
        new Date(now.getTime() + 5000),
      );

      // Should only have span edge, not duplicate log_correlation edge
      const edgesBetween = result.edges.filter(
        (e) =>
          (e.source === 'gateway' && e.target === 'backend') ||
          (e.source === 'backend' && e.target === 'gateway'),
      );
      expect(edgesBetween).toHaveLength(1);
      expect(edgesBetween[0].type).toBe('span');
    });

    it('should skip log correlation for ranges > 7 days', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();

      // Create log co-occurrence data
      for (let i = 0; i < 3; i++) {
        await createTestLog({
          projectId: context.project.id,
          service: 'svc-x',
          trace_id: traceId,
          time: now,
        });
        await createTestLog({
          projectId: context.project.id,
          service: 'svc-y',
          trace_id: traceId,
          time: now,
        });
      }

      // Query with > 7 day range (8 days)
      const eightDaysAgo = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);
      const result = await service.getEnrichedServiceDependencies(
        context.project.id,
        eightDaysAgo,
        new Date(now.getTime() + 5000),
      );

      // Should not have log_correlation edges
      const logEdges = result.edges.filter((e) => e.type === 'log_correlation');
      expect(logEdges).toHaveLength(0);
    });

    it('should use default time range when not provided', async () => {
      const result = await service.getEnrichedServiceDependencies(context.project.id);

      // Should not throw, default is last 24h
      expect(result).toBeDefined();
      expect(result.nodes).toBeDefined();
      expect(result.edges).toBeDefined();
    });

    it('should compute a true window p95 and avg latency from raw spans', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();

      // Parent in svc-health (duration 100), plus a second svc-health span
      // (duration 300) so avg/p95 are computed over the window, not defaulted.
      const parentSpan = await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        spanId: 'health-parent',
        serviceName: 'svc-health',
        startTime: now,
        durationMs: 100,
      });

      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        spanId: 'health-extra',
        serviceName: 'svc-health',
        startTime: new Date(now.getTime() + 5),
        durationMs: 300,
      });

      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId,
        parentSpanId: parentSpan.span_id,
        serviceName: 'svc-health-child',
        startTime: new Date(now.getTime() + 10),
      });

      const result = await service.getEnrichedServiceDependencies(
        context.project.id,
        new Date(now.getTime() - 5000),
        new Date(now.getTime() + 5000),
      );

      const node = result.nodes.find((n) => n.name === 'svc-health');
      expect(node).toBeDefined();
      // avg of 100 and 300 is 200; p95 is a true window percentile, not null.
      expect(node!.avgLatencyMs).toBeGreaterThan(0);
      expect(node!.p95LatencyMs).not.toBeNull();
      expect(node!.p95LatencyMs!).toBeGreaterThanOrEqual(100);
    });

    it('should handle multiple independent trace dependencies', async () => {
      const now = new Date();

      // Trace 1: A → B
      const trace1 = crypto.randomBytes(16).toString('hex');
      const parent1 = await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: trace1,
        spanId: 'multi-parent-1',
        serviceName: 'service-a',
        startTime: now,
      });
      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: trace1,
        parentSpanId: parent1.span_id,
        serviceName: 'service-b',
        startTime: new Date(now.getTime() + 10),
      });

      // Trace 2: B → C
      const trace2 = crypto.randomBytes(16).toString('hex');
      const parent2 = await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: trace2,
        spanId: 'multi-parent-2',
        serviceName: 'service-b',
        startTime: now,
      });
      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: trace2,
        parentSpanId: parent2.span_id,
        serviceName: 'service-c',
        startTime: new Date(now.getTime() + 10),
      });

      const result = await service.getEnrichedServiceDependencies(
        context.project.id,
        new Date(now.getTime() - 5000),
        new Date(now.getTime() + 5000),
      );

      expect(result.nodes).toHaveLength(3);
      expect(result.edges).toHaveLength(2);

      const edgeAB = result.edges.find((e) => e.source === 'service-a' && e.target === 'service-b');
      const edgeBC = result.edges.find((e) => e.source === 'service-b' && e.target === 'service-c');
      expect(edgeAB).toBeDefined();
      expect(edgeBC).toBeDefined();
    });

    it('should add log-only services as nodes with callCount 0', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();

      // Only log co-occurrence, no spans
      for (let i = 0; i < 3; i++) {
        await createTestLog({
          projectId: context.project.id,
          service: 'log-only-a',
          trace_id: traceId,
          time: new Date(now.getTime() + i),
        });
        await createTestLog({
          projectId: context.project.id,
          service: 'log-only-b',
          trace_id: traceId,
          time: new Date(now.getTime() + i + 1),
        });
      }

      const result = await service.getEnrichedServiceDependencies(
        context.project.id,
        new Date(now.getTime() - 5000),
        new Date(now.getTime() + 5000),
      );

      const nodeA = result.nodes.find((n) => n.name === 'log-only-a');
      const nodeB = result.nodes.find((n) => n.name === 'log-only-b');

      expect(nodeA).toBeDefined();
      expect(nodeA?.callCount).toBe(0);
      expect(nodeA?.totalCalls).toBe(0);
      // No spans for log-only services, so health stats default to null p95.
      expect(nodeA?.p95LatencyMs).toBeNull();

      expect(nodeB).toBeDefined();
      expect(nodeB?.callCount).toBe(0);
      expect(nodeB?.totalCalls).toBe(0);
      expect(nodeB?.p95LatencyMs).toBeNull();
    });

    it('should not add log edges below threshold (< 2 co-occurrences)', async () => {
      const traceId = crypto.randomBytes(16).toString('hex');
      const now = new Date();

      // Only 1 co-occurrence (below HAVING COUNT(*) >= 2 threshold)
      await createTestLog({
        projectId: context.project.id,
        service: 'below-thresh-a',
        trace_id: traceId,
        time: now,
      });
      await createTestLog({
        projectId: context.project.id,
        service: 'below-thresh-b',
        trace_id: traceId,
        time: new Date(now.getTime() + 1),
      });

      const result = await service.getEnrichedServiceDependencies(
        context.project.id,
        new Date(now.getTime() - 5000),
        new Date(now.getTime() + 5000),
      );

      // Should not find edges for this pair
      const edges = result.edges.filter(
        (e) =>
          (e.source === 'below-thresh-a' || e.target === 'below-thresh-a') &&
          (e.source === 'below-thresh-b' || e.target === 'below-thresh-b'),
      );
      expect(edges).toHaveLength(0);
    });

    it('should filter span dependencies by time range', async () => {
      const now = new Date();
      const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);

      // Old span dependency
      const oldTraceId = crypto.randomBytes(16).toString('hex');
      const oldParent = await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: oldTraceId,
        spanId: 'old-enr-parent',
        serviceName: 'old-svc-a',
        startTime: yesterday,
      });
      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: oldTraceId,
        parentSpanId: oldParent.span_id,
        serviceName: 'old-svc-b',
        startTime: yesterday,
      });

      // Recent span dependency
      const newTraceId = crypto.randomBytes(16).toString('hex');
      const newParent = await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: newTraceId,
        spanId: 'new-enr-parent',
        serviceName: 'new-svc-a',
        startTime: now,
      });
      await createTestSpan({
        projectId: context.project.id,
        organizationId: context.organization.id,
        traceId: newTraceId,
        parentSpanId: newParent.span_id,
        serviceName: 'new-svc-b',
        startTime: now,
      });

      const result = await service.getEnrichedServiceDependencies(
        context.project.id,
        new Date(now.getTime() - 1000),
        new Date(now.getTime() + 1000),
      );

      // Should only include recent dependency
      const oldEdge = result.edges.find(
        (e) => e.source === 'old-svc-a' && e.target === 'old-svc-b',
      );
      const newEdge = result.edges.find(
        (e) => e.source === 'new-svc-a' && e.target === 'new-svc-b',
      );
      expect(oldEdge).toBeUndefined();
      expect(newEdge).toBeDefined();
    });
  });
});

// ============================================================================
// W4: operations, latency histogram, list params, p95
// ============================================================================
describe('TracesService apm', () => {
  let service: TracesService;
  let context: Awaited<ReturnType<typeof createTestContext>>;

  beforeEach(async () => {
    service = new TracesService();
    context = await createTestContext();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const stat = (over: Record<string, unknown> = {}) => ({
    service: 'api',
    operation: 'GET /a',
    count: 10,
    errorCount: 0,
    avgMs: 10,
    p50Ms: 9,
    p95Ms: 50,
    p99Ms: 80,
    ...over,
  });

  it('listTraces forwards operation, attributeFilters, sortBy and sortOrder to queryTraces', async () => {
    const spy = vi.spyOn(reservoir, 'queryTraces').mockResolvedValue({ traces: [], total: 0 });
    const attributeFilters = [
      { key: 'http.method', op: 'equals' as const, value: 'GET', include_missing: false },
    ];

    await service.listTraces({
      projectId: context.project.id,
      operation: 'GET /a',
      attributeFilters,
      sortBy: 'duration',
      sortOrder: 'asc',
    });

    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: context.project.id,
        operation: 'GET /a',
        attributeFilters,
        sortBy: 'duration',
        sortOrder: 'asc',
      })
    );
  });

  it('getOperations sorts by p95 desc and derives errorRate and throughputPerMin', async () => {
    const to = new Date('2026-10-22T12:00:00.000Z');
    const from = new Date(to.getTime() - 60 * 60 * 1000);
    const spy = vi.spyOn(reservoir, 'getOperationStats').mockResolvedValue([
      stat({ operation: 'fast', p95Ms: 20, count: 30 }),
      stat({ operation: 'slow', p95Ms: 900, count: 120, errorCount: 12 }),
      stat({ operation: 'mid', p95Ms: 200, count: 60 }),
    ]);

    const rows = await service.getOperations({ projectId: context.project.id, from, to, limit: 10 });

    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: context.project.id, from, to, limit: 10 })
    );
    expect(rows.map((r) => r.operation)).toEqual(['slow', 'mid', 'fast']);
    expect(rows[0].errorRate).toBeCloseTo(0.1);
    expect(rows[0].throughputPerMin).toBe(2);
  });

  it('getOperations returns 0 rates for a zero-length window and for count 0', async () => {
    const at = new Date('2026-10-22T12:00:00.000Z');
    vi.spyOn(reservoir, 'getOperationStats').mockResolvedValue([
      stat({ operation: 'a', count: 5, errorCount: 1 }),
      stat({ operation: 'b', count: 0, errorCount: 0 }),
    ]);

    const rows = await service.getOperations({ projectId: context.project.id, from: at, to: at });

    for (const row of rows) {
      expect(row.throughputPerMin).toBe(0);
      expect(Number.isFinite(row.errorRate)).toBe(true);
    }
    expect(rows.find((r) => r.operation === 'b')!.errorRate).toBe(0);
    expect(rows.find((r) => r.operation === 'a')!.errorRate).toBeCloseTo(0.2);
  });

  it('getLatencyHistogram passes bounds and counts through unchanged', async () => {
    const histogram = { bounds: [1, 10, 100], counts: [0, 3, 4, 1] };
    const spy = vi.spyOn(reservoir, 'getLatencyHistogram').mockResolvedValue(histogram);

    const result = await service.getLatencyHistogram({
      projectId: context.project.id,
      service: 'api',
      operation: 'GET /a',
    });

    expect(result).toEqual(histogram);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: context.project.id, service: 'api', operation: 'GET /a' })
    );
  });

  describe('getStats p95', () => {
    it('comes from getOperationStats, not the trace sample', async () => {
      const opSpy = vi.spyOn(reservoir, 'getOperationStats').mockResolvedValue([stat({ p95Ms: 321 })]);
      const traceSpy = vi.spyOn(reservoir, 'queryTraces');

      const stats = await service.getStats(context.project.id);

      expect(opSpy).toHaveBeenCalled();
      expect(traceSpy).not.toHaveBeenCalled();
      expect(stats.p95_duration_ms).toBe(321);
    });

    it('uses the selected operation row', async () => {
      vi.spyOn(reservoir, 'getOperationStats').mockResolvedValue([
        stat({ operation: 'a', p95Ms: 40 }),
        stat({ operation: 'b', p95Ms: 700 }),
      ]);
      const histSpy = vi.spyOn(reservoir, 'getLatencyHistogram');

      const stats = await service.getStats(context.project.id, undefined, undefined, { operation: 'b' });

      expect(stats.p95_duration_ms).toBe(700);
      expect(histSpy).not.toHaveBeenCalled();
    });

    it('interpolates from histogram buckets when several operations match', async () => {
      vi.spyOn(reservoir, 'getOperationStats').mockResolvedValue([
        stat({ operation: 'a', p95Ms: 40 }),
        stat({ operation: 'b', p95Ms: 700 }),
      ]);
      // 100 spans, all in the (10, 100] bucket: p95 sits 95 percent into it.
      vi.spyOn(reservoir, 'getLatencyHistogram').mockResolvedValue({
        bounds: [1, 10, 100],
        counts: [0, 0, 100, 0],
      });

      const stats = await service.getStats(context.project.id);

      expect(stats.p95_duration_ms).toBeCloseTo(10 + 0.95 * 90, 1);
    });

    it('falls back to the histogram for an operation outside the busiest rows', async () => {
      const many = Array.from({ length: 100 }, (_, i) => stat({ operation: `op${i}`, p95Ms: 5 }));
      vi.spyOn(reservoir, 'getOperationStats').mockResolvedValue(many);
      const histSpy = vi.spyOn(reservoir, 'getLatencyHistogram').mockResolvedValue({
        bounds: [1, 10, 100],
        counts: [0, 0, 100, 0],
      });

      const stats = await service.getStats(context.project.id, undefined, undefined, { operation: 'rare' });

      expect(histSpy).toHaveBeenCalledWith(expect.objectContaining({ operation: 'rare' }));
      expect(stats.p95_duration_ms).toBeGreaterThan(0);
    });

    it('is 0 when there are no spans', async () => {
      vi.spyOn(reservoir, 'getOperationStats').mockResolvedValue([]);

      const stats = await service.getStats(context.project.id);

      expect(stats.p95_duration_ms).toBe(0);
    });

    it('reads real entry spans from the database', async () => {
      const empty = await service.getStats(context.project.id);
      expect(empty.p95_duration_ms).toBe(0);

      const start = new Date(Date.now() - 60_000);
      for (let d = 10; d <= 100; d += 10) {
        await createTestSpan({
          projectId: context.project.id,
          organizationId: context.organization.id,
          serviceName: 'api',
          operationName: 'GET /a',
          kind: 'SERVER',
          startTime: start,
          durationMs: d,
        });
      }

      const stats = await service.getStats(context.project.id);

      expect(stats.p95_duration_ms).toBeGreaterThanOrEqual(10);
      expect(stats.p95_duration_ms).toBeLessThanOrEqual(100);
    });
  });
});
