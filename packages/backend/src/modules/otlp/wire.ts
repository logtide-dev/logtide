/**
 * The protobuf replies of OTLP, the same over gRPC and over HTTP.
 */
import { createRequire } from 'module';
import protobuf from 'protobufjs/minimal.js';

const require = createRequire(import.meta.url);
const $root = require('@opentelemetry/otlp-transformer/build/esm/generated/root.js');
const collector = $root.opentelemetry.proto.collector;

export type OtlpSignal = 'logs' | 'traces' | 'metrics';

interface Encoder {
  encode(message: object): { finish(): Uint8Array };
}

const RESPONSES: Record<OtlpSignal, Encoder> = {
  logs: collector.logs.v1.ExportLogsServiceResponse,
  traces: collector.trace.v1.ExportTraceServiceResponse,
  metrics: collector.metrics.v1.ExportMetricsServiceResponse,
};

const REJECTED: Record<OtlpSignal, string> = {
  logs: 'rejectedLogRecords',
  traces: 'rejectedSpans',
  metrics: 'rejectedDataPoints',
};

export interface PartialSuccess {
  rejectedLogRecords?: number;
  rejectedSpans?: number;
  rejectedDataPoints?: number;
  errorMessage?: string;
}

/** A full success leaves partial_success unset, as the specification asks. */
export function encodeExportResponse(signal: OtlpSignal, partialSuccess?: PartialSuccess): Uint8Array {
  const complete = !partialSuccess?.errorMessage && !partialSuccess?.[REJECTED[signal] as 'rejectedSpans'];
  return RESPONSES[signal].encode(complete ? {} : { partialSuccess }).finish();
}

const RETRY_INFO_TYPE = 'type.googleapis.com/google.rpc.RetryInfo';

/** A google.rpc.Status, with one google.rpc.RetryInfo when a delay is given. */
export function encodeRpcStatus(code: number, message: string, retrySeconds?: number): Buffer {
  const status = protobuf.Writer.create().uint32(8).int32(code).uint32(18).string(message);
  if (retrySeconds !== undefined) {
    const duration = protobuf.Writer.create().uint32(8).int64(retrySeconds).finish();
    const retryInfo = protobuf.Writer.create().uint32(10).bytes(duration).finish();
    const any = protobuf.Writer.create().uint32(10).string(RETRY_INFO_TYPE).uint32(18).bytes(retryInfo).finish();
    status.uint32(26).bytes(any);
  }
  return Buffer.from(status.finish());
}
