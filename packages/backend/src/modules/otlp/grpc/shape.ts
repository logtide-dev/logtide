/**
 * How many messages an OTLP export holds, read off the wire without building
 * them. Memory goes with this number, not with the bytes: an empty log record
 * takes 2 of the 16 MB a message may have, and thousands of bytes once decoded.
 */
import protobuf from 'protobufjs/minimal.js';
import type { OtlpSignal } from './server.js';

export interface Shape {
  /** Log records, spans or data points. */
  records: number;
  /** Every nested message, records included. */
  messages: number;
}

/** For each message of the OTLP protos: field number to the message it holds. */
type Schema = {
  [field: number]: Schema | undefined;
  record?: true;
  /** Fields that are lists of 64 bit integers, and the bytes one takes at least. */
  integers?: { [field: number]: number };
};
/** Each becomes an object and a text while it is decoded: half of what a message costs. */
const PER_INTEGER = 0.5;

const anyValue: Schema = {};
const keyValue: Schema = { 2: anyValue };
anyValue[5] = { 1: anyValue };
anyValue[6] = { 1: keyValue };
const resource: Schema = { 1: keyValue, 3: {} };
const scope: Schema = { 3: keyValue };
const attributed = (field: number): Schema => ({ [field]: keyValue });
const exemplar = attributed(7);

const logRecord: Schema = { record: true, 5: anyValue, 6: keyValue };
const span: Schema = { record: true, 9: keyValue, 11: attributed(3), 13: attributed(4), 15: {} };
const numberPoint: Schema = { record: true, 5: exemplar, 7: keyValue };
const histogramPoint: Schema = { record: true, integers: { 6: 8 }, 8: exemplar, 9: keyValue };
const buckets: Schema = { integers: { 2: 1 } };
const exponentialPoint: Schema = { record: true, 1: keyValue, 8: buckets, 9: buckets, 11: exemplar };
const summaryPoint: Schema = { record: true, 6: {}, 7: keyValue };
const metric: Schema = {
  5: { 1: numberPoint },
  7: { 1: numberPoint },
  9: { 1: histogramPoint },
  10: { 1: exponentialPoint },
  11: { 1: summaryPoint },
  12: keyValue,
};

const request = (items: Schema): Schema => ({ 1: { 1: resource, 2: { 1: scope, 2: items } } });
const REQUESTS: Record<OtlpSignal, Schema> = {
  logs: request(logRecord),
  traces: request(span),
  metrics: request(metric),
};

/**
 * Stops counting past a limit or at bytes that are not protobuf, which the
 * decoder then refuses. No recursion: a deeply nested value is no error here.
 */
export function measureExport(signal: OtlpSignal, message: Buffer, limit: Shape): Shape {
  const shape = { records: 0, messages: 0 };
  const reader = protobuf.Reader.create(message);
  const open: Array<{ schema: Schema; end: number }> = [{ schema: REQUESTS[signal], end: reader.len }];
  try {
    while (open.length > 0) {
      const { schema, end } = open[open.length - 1];
      if (reader.pos >= end) {
        open.pop();
        continue;
      }
      const tag = reader.uint32();
      const integer = schema.integers?.[tag >>> 3];
      if (integer) {
        const length = (tag & 7) === 2 ? reader.uint32() : 0;
        shape.messages += PER_INTEGER * Math.max(1, length / integer);
        if (length) reader.skip(length);
        else if ((tag & 7) !== 2) reader.skipType(tag & 7);
        if (shape.messages > limit.messages) break;
        continue;
      }
      const child = (tag & 7) === 2 ? schema[tag >>> 3] : undefined;
      if (!child) {
        reader.skipType(tag & 7);
        continue;
      }
      const childEnd = reader.uint32() + reader.pos;
      if (childEnd > end) break;
      shape.messages++;
      if (child.record) shape.records++;
      if (shape.records > limit.records || shape.messages > limit.messages) break;
      open.push({ schema: child, end: childEnd });
    }
  } catch {
    // Truncated or unreadable.
  }
  return shape;
}
