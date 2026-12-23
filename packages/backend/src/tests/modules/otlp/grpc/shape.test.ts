import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { measureExport } from '../../../../modules/otlp/grpc/shape.js';

const require = createRequire(import.meta.url);
const $root = require('@opentelemetry/otlp-transformer/build/esm/generated/root.js');
const collector = $root.opentelemetry.proto.collector;
const NONE = { records: Infinity, messages: Infinity };

const encode = (type: any, body: object): Buffer => Buffer.from(type.encode(type.fromObject(body)).finish());
const attributes = [{ key: 'k', value: { arrayValue: { values: [{ kvlistValue: { values: [{ key: 'n', value: { intValue: 1 } }] } }] } } }];

describe('shape of an export', () => {
  it('counts log records and what they hold', () => {
    const bytes = encode(collector.logs.v1.ExportLogsServiceRequest, {
      resourceLogs: [{ resource: {}, scopeLogs: [{ logRecords: [{ body: { stringValue: 'a' }, attributes }, {}] }] }],
    });
    // resource logs, resource, scope logs, 2 records, body, and 7 of the attribute
    expect(measureExport('logs', bytes, NONE)).toEqual({ records: 2, messages: 13 });
  });

  it('counts spans, with events and links', () => {
    const bytes = encode(collector.trace.v1.ExportTraceServiceRequest, {
      resourceSpans: [{ scopeSpans: [{ spans: [{ name: 's', events: [{ name: 'e' }], links: [{}], status: {} }] }] }],
    });
    expect(measureExport('traces', bytes, NONE)).toEqual({ records: 1, messages: 6 });
  });

  it('counts the data points of every kind of metric', () => {
    const point = { timeUnixNano: 1, attributes: [{ key: 'a', value: { stringValue: 'b' } }] };
    const bytes = encode(collector.metrics.v1.ExportMetricsServiceRequest, {
      resourceMetrics: [{ scopeMetrics: [{ metrics: [
        { gauge: { dataPoints: [point] } },
        { sum: { dataPoints: [point] } },
        { histogram: { dataPoints: [point] } },
        { exponentialHistogram: { dataPoints: [point] } },
        { summary: { dataPoints: [point] } },
      ] }] }],
    });
    expect(measureExport('metrics', bytes, NONE).records).toBe(5);
  });

  it('counts the integers of histogram buckets, half a message each', () => {
    const count = (metric: object) =>
      measureExport('metrics', encode(collector.metrics.v1.ExportMetricsServiceRequest, {
        resourceMetrics: [{ scopeMetrics: [{ metrics: [metric] }] }],
      }), NONE).messages;
    const bucketCounts = new Array(1000).fill(1);
    const exponential = (positive: object) => count({ exponentialHistogram: { dataPoints: [{ positive }] } });
    expect(exponential({ bucketCounts }) - exponential({})).toBe(500);
    const histogram = (point: object) => count({ histogram: { dataPoints: [point] } });
    expect(histogram({ bucketCounts }) - histogram({})).toBe(500);
  });

  it('stops at a limit and at bytes that are not protobuf', () => {
    const bytes = encode(collector.logs.v1.ExportLogsServiceRequest, {
      resourceLogs: [{ scopeLogs: [{ logRecords: [{}, {}, {}, {}] }] }],
    });
    expect(measureExport('logs', bytes, { records: 2, messages: 100 }).records).toBe(3);
    expect(measureExport('logs', Buffer.from([0x0a, 0xff, 0xff]), NONE)).toEqual({ records: 0, messages: 0 });
  });
});
