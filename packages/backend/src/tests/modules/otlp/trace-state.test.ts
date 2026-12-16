import { createRequire } from 'module';
import { describe, expect, it } from 'vitest';
import {
  aggregateTraces,
  parseOtlpTracesJson,
  parseOtlpTracesProtobuf,
  transformOtlpToSpans,
} from '../../../modules/otlp/trace-transformer.js';

const require = createRequire(import.meta.url);
const $root = require('@opentelemetry/otlp-transformer/build/esm/generated/root.js');
const ExportTraceServiceRequest = $root.opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest;

const TRACE_A = 'a'.repeat(32);
const TRACE_B = 'b'.repeat(32);

const body = (spans: Array<Record<string, unknown>>) => ({
  resourceSpans: [
    {
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'api' } }] },
      scopeSpans: [{ spans }],
    },
  ],
});

const span = (traceId: string, spanId: string, extra: Record<string, unknown> = {}) => ({
  traceId,
  spanId,
  name: 'op',
  startTimeUnixNano: '1700000000000000000',
  endTimeUnixNano: '1700000000100000000',
  ...extra,
});

describe('tracestate in the span transform', () => {
  it('TT01 reads traceState and trace_state from JSON', () => {
    const { spans } = transformOtlpToSpans(
      parseOtlpTracesJson(
        body([
          span(TRACE_A, '1'.repeat(16), { traceState: 'ot=th:8' }),
          span(TRACE_A, '2'.repeat(16), { trace_state: 'ot=th:c' }),
        ]),
      ),
    );
    expect(spans.map((s) => s.trace_state)).toEqual(['ot=th:8', 'ot=th:c']);
  });

  it('TT02 reads traceState from a protobuf body', async () => {
    const message = ExportTraceServiceRequest.create(
      body([
        span('', '', {
          traceId: Buffer.from(TRACE_A, 'hex'),
          spanId: Buffer.from('1'.repeat(16), 'hex'),
          startTimeUnixNano: 1700000000000000000,
          endTimeUnixNano: 1700000000100000000,
          traceState: 'ot=th:8',
        }),
      ]),
    );
    const buffer = Buffer.from(ExportTraceServiceRequest.encode(message).finish());
    const { spans } = transformOtlpToSpans(await parseOtlpTracesProtobuf(buffer));
    expect(spans).toHaveLength(1);
    expect(spans[0].trace_id).toBe(TRACE_A);
    expect(spans[0].trace_state).toBe('ot=th:8');
  });

  it('TT03 leaves the key out without a usable tracestate', () => {
    const { spans } = transformOtlpToSpans(
      parseOtlpTracesJson(
        body([
          span(TRACE_A, '1'.repeat(16)),
          span(TRACE_A, '2'.repeat(16), { traceState: '' }),
          span(TRACE_A, '3'.repeat(16), { traceState: { ot: 'th:8' } }),
          span(TRACE_A, '4'.repeat(16), { traceState: 42 }),
        ]),
      ),
    );
    expect(spans).toHaveLength(4);
    for (const s of spans) expect('trace_state' in s).toBe(false);
  });

  it('TT04 aggregateTraces gives the summaries of the transform', () => {
    const { spans, traces } = transformOtlpToSpans(
      parseOtlpTracesJson(
        body([
          span(TRACE_A, '1'.repeat(16), { parentSpanId: '9'.repeat(16) }),
          span(TRACE_B, '2'.repeat(16), { status: { code: 2 } }),
          span(TRACE_A, '3'.repeat(16), { name: 'root', endTimeUnixNano: '1700000000900000000' }),
        ]),
      ),
    );
    expect(traces.size).toBe(2);
    expect(traces.get(TRACE_A)).toMatchObject({ span_count: 2, root_operation_name: 'root', duration_ms: 900 });
    expect(traces.get(TRACE_B)).toMatchObject({ span_count: 1, error: true });
    expect(aggregateTraces(spans)).toEqual(traces);
  });
});
