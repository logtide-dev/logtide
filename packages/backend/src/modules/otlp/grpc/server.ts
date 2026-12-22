/**
 * OTLP/gRPC transport: the three Export methods and the limits around them.
 *
 * It knows nothing about keys or storage: who calls and what happens to the
 * bytes are passed in (see services.ts).
 *
 * What bounds a hostile client:
 * - the key is checked before a byte of the message is read;
 * - calls at once are limited, per process and per project, and the ones over
 *   the limit are asked to send again (UNAVAILABLE), never queued;
 * - a message has to arrive in receiveTimeoutMs and be at most 16 MB once
 *   decompressed (grpc-js stops inflating there) and 100 000 records;
 * - large exports are processed one after the other, or their decoded form
 *   does not fit in memory;
 * - a stream the server has answered is closed, or grpc-js would keep the part
 *   of a message it received for as long as the client holds the stream open;
 * - connections, streams per connection and idle connections are limited.
 */
import * as grpc from '@grpc/grpc-js';
import net from 'node:net';
import http2 from 'node:http2';
import { GrpcStatusError, toGrpcStatus } from './status.js';
import { measureExport } from './shape.js';
import { Turns } from './turns.js';
import type { OtlpSignal } from '../wire.js';

export type { OtlpSignal };

export const OTLP_METHODS: Record<OtlpSignal, string> = {
  logs: '/opentelemetry.proto.collector.logs.v1.LogsService/Export',
  traces: '/opentelemetry.proto.collector.trace.v1.TraceService/Export',
  metrics: '/opentelemetry.proto.collector.metrics.v1.MetricsService/Export',
};

export interface OtlpGrpcIdentity {
  projectId: string;
  organizationId: string;
}

export interface CallOrigin {
  signal: OtlpSignal;
  /** Address of the connection, a proxy's when there is one. */
  peer: string;
}

export interface OtlpGrpcDeps {
  authenticate(metadata: grpc.Metadata, origin: CallOrigin): Promise<OtlpGrpcIdentity>;
  /** Takes the decompressed request message, returns the response message. */
  handlers: Record<OtlpSignal, (message: Buffer, identity: OtlpGrpcIdentity) => Promise<Uint8Array>>;
}

export interface OtlpGrpcOptions {
  host: string;
  port: number;
  /** PEM. Without it the server speaks cleartext HTTP/2. */
  tls?: { cert: Buffer; key: Buffer };
  maxConnections?: number;
  maxConcurrentRequests?: number;
  receiveTimeoutMs?: number;
  idleTimeoutMs?: number;
  shutdownGraceMs?: number;
}

export interface OtlpGrpcServer {
  port: number;
  stats(): { connections: number; requests: number };
  /** Takes no more calls, waits for the ones in progress, then closes. */
  close(): Promise<void>;
}

export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_CONNECTIONS = 500;
export const DEFAULT_MAX_CONCURRENT_REQUESTS = 16;
const MAX_STREAMS_PER_CONNECTION = 16;
const RECEIVE_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 5 * 60_000;
const SHUTDOWN_GRACE_MS = 10_000;
/** What one export may hold: 12 times the batch of a default collector. */
export const MAX_RECORDS = 100_000;
const MAX_MESSAGES = 1_000_000;
/** Bytes of messages received and not yet answered. */
const MAX_HELD_BYTES = 2 * MAX_MESSAGE_BYTES;
/** Cost of the exports processed at once: their bytes and their messages decoded. */
const PROCESSING_BUDGET = MAX_MESSAGE_BYTES;
const MESSAGE_COST = 256;
/** Within the 10 seconds an SDK waits for an answer. */
const TURN_WAIT_MS = 5000;
/** Seconds asked of a call turned away because the server is full. */
const BUSY_RETRY_SECONDS = 1;
/** Time to send the status of a call before its stream is closed. */
const FLUSH_MS = 1000;

interface CallState {
  identity?: OtlpGrpcIdentity;
  /** The client sent its whole message. */
  received: boolean;
  processing: boolean;
  ended: boolean;
  timer?: NodeJS.Timeout;
  release(): void;
}

const busy = () => new GrpcStatusError(grpc.status.UNAVAILABLE, 'Server busy, send again', BUSY_RETRY_SECONDS);

export async function startOtlpGrpcServer(
  deps: OtlpGrpcDeps,
  options: OtlpGrpcOptions
): Promise<OtlpGrpcServer> {
  const {
    maxConnections = DEFAULT_MAX_CONNECTIONS,
    maxConcurrentRequests = DEFAULT_MAX_CONCURRENT_REQUESTS,
    receiveTimeoutMs = RECEIVE_TIMEOUT_MS,
    idleTimeoutMs = IDLE_TIMEOUT_MS,
    shutdownGraceMs = SHUTDOWN_GRACE_MS,
  } = options;
  // One project cannot take every slot from the others.
  const maxPerProject = Math.max(1, Math.floor((maxConcurrentRequests * 3) / 4));
  const maxAuthenticating = maxConcurrentRequests * 4;

  const calls = new WeakMap<grpc.Metadata, CallState>();
  const perProject = new Map<string, number>();
  let requests = 0;
  let authenticating = 0;
  let held = 0;
  const turns = new Turns(PROCESSING_BUDGET);
  let closing = false;

  function takeSlot(state: CallState, projectId: string): void {
    const held = perProject.get(projectId) ?? 0;
    if (requests >= maxConcurrentRequests || held >= maxPerProject) throw busy();
    requests++;
    perProject.set(projectId, held + 1);
    let taken = true;
    state.release = () => {
      if (!taken) return;
      taken = false;
      requests--;
      const left = perProject.get(projectId)! - 1;
      if (left === 0) perProject.delete(projectId);
      else perProject.set(projectId, left);
    };
  }

  const signalOf = new Map(Object.entries(OTLP_METHODS).map(([signal, path]) => [path, signal as OtlpSignal]));

  const admission: grpc.ServerInterceptor = (method, call) => {
    const state: CallState = { received: false, processing: false, ended: false, release: () => {} };
    // Private to grpc-js, and the only way to close a stream (a test holds it).
    const stream = (call as unknown as { stream?: http2.ServerHttp2Stream }).stream;

    const end = () => {
      state.ended = true;
      clearTimeout(state.timer);
      if (!state.processing) state.release();
      if (!state.received && stream) {
        setTimeout(() => {
          if (!stream.closed && !stream.destroyed) stream.close(http2.constants.NGHTTP2_CANCEL);
        }, FLUSH_MS).unref();
      }
    };
    const refuse = (error: unknown) => call.sendStatus(toGrpcStatus(error));

    async function admit(metadata: grpc.Metadata): Promise<boolean> {
      if (closing || authenticating >= maxAuthenticating) throw busy();
      authenticating++;
      try {
        const origin = { signal: signalOf.get(method.path)!, peer: call.getConnectionInfo().remoteAddress ?? '' };
        state.identity = await deps.authenticate(metadata, origin);
      } finally {
        authenticating--;
      }
      if (state.ended) return false;
      takeSlot(state, state.identity.projectId);
      state.timer = setTimeout(
        () => refuse(new GrpcStatusError(grpc.status.UNAVAILABLE, 'Message not received in time, send again', BUSY_RETRY_SECONDS)),
        receiveTimeoutMs
      );
      state.timer.unref();
      calls.set(metadata, state);
      return true;
    }

    return new grpc.ServerInterceptingCall(call, {
      start: (next) => {
        next({
          onReceiveMetadata: (metadata, forward) => {
            admit(metadata).then((admitted) => admitted && forward(metadata), refuse);
          },
          onReceiveHalfClose: (forward) => {
            state.received = true;
            clearTimeout(state.timer);
            forward();
          },
          onCancel: end,
        });
      },
    });
  };

  /** Stores a received message, when there is memory for it. */
  async function storeWhenRoom(signal: OtlpSignal, message: Buffer, state: CallState): Promise<Uint8Array> {
    const shape = measureExport(signal, message, { records: MAX_RECORDS, messages: MAX_MESSAGES });
    if (shape.records > MAX_RECORDS || shape.messages > MAX_MESSAGES) {
      // Without RetryInfo: the same batch would be refused again.
      throw new GrpcStatusError(
        grpc.status.RESOURCE_EXHAUSTED,
        `Too much in one export, the limit is ${MAX_RECORDS} records: send smaller batches`
      );
    }
    if (held > 0 && held + message.length > MAX_HELD_BYTES) throw busy();
    held += message.length;
    try {
      const free = await turns.take(message.length + shape.messages * MESSAGE_COST, TURN_WAIT_MS);
      if (!free) throw busy();
      try {
        // The client stopped waiting and will send again: storing now would
        // keep the records twice.
        if (state.ended) throw busy();
        state.processing = true;
        return await deps.handlers[signal](message, state.identity!);
      } finally {
        free();
      }
    } finally {
      held -= message.length;
    }
  }

  const unary =
    (signal: OtlpSignal): grpc.handleUnaryCall<Buffer, Uint8Array> =>
    (call, callback) => {
      const state = calls.get(call.metadata);
      if (!state?.identity) {
        callback({ code: grpc.status.INTERNAL, details: 'Call not admitted' });
        return;
      }
      storeWhenRoom(signal, call.request, state)
        .then(
          (response) => callback(null, response),
          (error) => callback(toGrpcStatus(error))
        )
        .finally(() => {
          state.processing = false;
          state.release();
        });
    };

  const server = new grpc.Server({
    'grpc.max_receive_message_length': MAX_MESSAGE_BYTES,
    'grpc.max_concurrent_streams': MAX_STREAMS_PER_CONNECTION,
    'grpc.max_connection_idle_ms': idleTimeoutMs,
    'grpc.keepalive_time_ms': 60_000,
    'grpc.keepalive_timeout_ms': 20_000,
    'grpc.enable_channelz': 0,
    interceptors: [admission],
  });
  for (const signal of Object.keys(OTLP_METHODS) as OtlpSignal[]) {
    const bytes = (value: Uint8Array) => Buffer.from(value);
    server.addService(
      {
        Export: {
          path: OTLP_METHODS[signal],
          requestStream: false,
          responseStream: false,
          requestSerialize: bytes,
          requestDeserialize: (value: Buffer) => value,
          responseSerialize: bytes,
          responseDeserialize: (value: Buffer) => value,
        },
      },
      { Export: unary(signal) }
    );
  }

  const credentials = options.tls
    ? grpc.ServerCredentials.createSsl(null, [{ cert_chain: options.tls.cert, private_key: options.tls.key }])
    : grpc.ServerCredentials.createInsecure();
  const injector = server.createConnectionInjector(credentials);

  // The listener is ours: grpc-js has no limit on connections.
  const sockets = new Set<net.Socket>();
  const listener = net.createServer({ noDelay: true }, (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    injector.injectConnection(socket);
  });
  listener.maxConnections = maxConnections;

  try {
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(options.port, options.host, () => {
        listener.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    server.forceShutdown();
    throw error;
  }
  listener.on('error', (error) => console.error('[OTLP gRPC] Listener error:', error.message));

  let closed: Promise<void> | undefined;
  async function shutdown(): Promise<void> {
    closing = true;
    listener.close();
    // GOAWAY: the client opens no more calls here, the open ones go on.
    injector.drain(shutdownGraceMs);
    const deadline = Date.now() + shutdownGraceMs;
    while ((requests > 0 || sockets.size > 0) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    for (const socket of sockets) socket.destroy();
    server.forceShutdown();
  }

  return {
    port: (listener.address() as net.AddressInfo).port,
    stats: () => ({ connections: sockets.size, requests }),
    close: () => (closed ??= shutdown()),
  };
}
