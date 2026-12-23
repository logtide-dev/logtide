/** A bare gRPC client for the OTLP services: raw bytes in, raw bytes out. */
import * as grpc from '@grpc/grpc-js';

export const PATHS = {
  logs: '/opentelemetry.proto.collector.logs.v1.LogsService/Export',
  traces: '/opentelemetry.proto.collector.trace.v1.TraceService/Export',
  metrics: '/opentelemetry.proto.collector.metrics.v1.MetricsService/Export',
} as const;

export interface CallResult {
  code: grpc.status;
  details: string;
  response: Buffer | null;
  /** Seconds of the RetryInfo of the status details, null without one. */
  retrySeconds: number | null;
}

/** Reads retry_delay.seconds out of grpc-status-details-bin, without the proto files. */
export function retrySecondsOf(metadata: grpc.Metadata | undefined): number | null {
  const raw = metadata?.get('grpc-status-details-bin')[0];
  if (!raw) return null;
  const text = Buffer.from(raw as Buffer);
  const marker = Buffer.from('type.googleapis.com/google.rpc.RetryInfo');
  const at = text.indexOf(marker);
  if (at < 0) return null;
  // Any.value: tag 0x12, length, RetryInfo { 0x0a, length, Duration { 0x08, seconds } }
  const value = text.subarray(at + marker.length);
  if (value[0] !== 0x12 || value[2] !== 0x0a || value[4] !== 0x08) return null;
  return value[5];
}

export function connect(
  port: number,
  options: grpc.ChannelOptions = {},
  credentials: grpc.ChannelCredentials = grpc.credentials.createInsecure()
): grpc.Client {
  return new grpc.Client(`127.0.0.1:${port}`, credentials, {
    'grpc.max_send_message_length': -1,
    'grpc.enable_retries': 0,
    'grpc.use_local_subchannel_pool': 1,
    ...options,
  });
}

export function call(
  client: grpc.Client,
  path: string,
  body: Uint8Array,
  headers: Record<string, string> = {},
  options: grpc.CallOptions = {}
): Promise<CallResult> {
  const metadata = new grpc.Metadata();
  for (const [name, value] of Object.entries(headers)) metadata.set(name, value);
  return new Promise((resolve) => {
    client.makeUnaryRequest(
      path,
      (bytes: Buffer) => bytes,
      (bytes: Buffer) => bytes,
      Buffer.from(body),
      metadata,
      { deadline: Date.now() + 15_000, ...options },
      (error, response) => {
        resolve({
          code: error ? error.code : grpc.status.OK,
          details: error?.details ?? '',
          response: response ?? null,
          retrySeconds: retrySecondsOf(error?.metadata),
        });
      }
    );
  });
}
