/**
 * Numbers, ids and names of an export have a length: what is longer is left
 * out or cut, at a cost that does not depend on how long it is.
 */
import { describe, it, expect } from 'vitest';
import { toNanos, transformOtlpToLogTide } from '../../../modules/otlp/transformer.js';
import { transformOtlpToSpans } from '../../../modules/otlp/trace-transformer.js';
import { transformOtlpToMetrics } from '../../../modules/otlp/metric-transformer.js';

const NORMAL = '1700000000000000000';
const AT_LIMIT = NORMAL.padStart(32, '0');
const LONG = '9'.repeat(4_000_000);
const TRACE = 'a'.repeat(32);
const SPAN = 'b'.repeat(16);

/** Far above what these take, far below what parsing LONG as a BigInt does. */
function quickly<T>(work: () => T): T {
  const started = performance.now();
  const result = work();
  expect(performance.now() - started).toBeLessThan(1000);
  return result;
}

const isNow = (iso: string | Date) => Math.abs(new Date(iso).getTime() - Date.now()) < 60_000;

describe('lengths in OTLP', () => {
  it('reads a timestamp of normal length and one of 32 characters', () => {
    expect(toNanos(NORMAL)).toBe(1_700_000_000_000_000_000n);
    expect(toNanos(AT_LIMIT)).toBe(1_700_000_000_000_000_000n);
    expect(() => toNanos('0'.repeat(33))).toThrow();
  });

  it('takes the current time for a longer timestamp of a log', () => {
    const [log] = quickly(() =>
      transformOtlpToLogTide({
        resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: LONG, body: { stringValue: 'x' } }] }] }],
      })
    );
    expect(isNow(log.time)).toBe(true);
  });

  it('does the same for spans and their events, with no duration', () => {
    const { spans } = quickly(() =>
      transformOtlpToSpans({
        resourceSpans: [{ scopeSpans: [{ spans: [{
          traceId: TRACE,
          spanId: SPAN,
          name: LONG,
          startTimeUnixNano: LONG,
          endTimeUnixNano: LONG,
          events: [{ name: LONG, timeUnixNano: LONG }],
          attributes: [{ key: LONG, value: { intValue: LONG } }],
        }] }] }],
      })
    );
    const [span] = spans;
    expect(isNow(span.start_time)).toBe(true);
    expect(span.duration_ms).toBe(0);
    expect(span.duration_us).toBeUndefined();
    expect(span.operation_name).toHaveLength(1024);
    expect(span.events![0].name).toHaveLength(1024);
    // The value is kept, as the text it is.
    expect(Object.entries(span.attributes!)).toEqual([[LONG.slice(0, 1024), LONG]]);
  });

  it('drops a span whose id is no id, and a link or a trace id of a log like it', () => {
    const span = { traceId: LONG, spanId: SPAN, name: 's' };
    const { spans, skipped } = quickly(() =>
      transformOtlpToSpans({
        resourceSpans: [{ scopeSpans: [{ spans: [span, { ...span, traceId: TRACE, parentSpanId: LONG, links: [{ traceId: LONG, spanId: SPAN }] }] }] }],
      })
    );
    expect(skipped).toBe(1);
    expect(spans[0].parent_span_id).toBeUndefined();
    expect(spans[0].links).toEqual([]);
    const [log] = transformOtlpToLogTide({
      resourceLogs: [{ scopeLogs: [{ logRecords: [{ traceId: LONG, spanId: LONG, body: { stringValue: 'x' } }] }] }],
    });
    expect([log.trace_id, log.span_id]).toEqual([undefined, undefined]);
  });

  it('bounds the numbers of metrics', () => {
    const point = { timeUnixNano: LONG, asInt: LONG, count: LONG, sum: LONG as unknown as number };
    const records = quickly(() =>
      transformOtlpToMetrics({
        resourceMetrics: [{ scopeMetrics: [{ metrics: [
          { name: LONG, gauge: { dataPoints: [point] } },
          { name: 'h', histogram: { dataPoints: [{ ...point, bucketCounts: [LONG, '2'] }] } },
          { name: 'e', exponentialHistogram: { dataPoints: [{ ...point, zeroCount: LONG, positive: { bucketCounts: [LONG] } }] } },
        ] }] }],
      })
    );
    expect(records[0].metricName).toHaveLength(1024);
    expect(records[0].value).toBe(0);
    expect(isNow(records[0].time)).toBe(true);
    expect(records[1].histogramData).toMatchObject({ count: 0, bucket_counts: [0, 2] });
    expect(records[2].histogramData).toMatchObject({ count: 0, zero_count: 0 });
  });
});
