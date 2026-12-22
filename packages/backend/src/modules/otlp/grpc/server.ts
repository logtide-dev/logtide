/**
 * OTLP/gRPC transport: the three Export methods and the limits around them.
 *
 * It knows nothing about keys or storage: who calls and what happens to the
 * bytes are passed in (see services.ts).
 *
 * What bounds a hostile client:
 * - a connection without a valid key is closed early (connections.ts);
 * - the key is checked before a byte of the message is read;
 * - calls at once are limited, per process and per organization; over the
 *   limit a client is asked to send again (UNAVAILABLE);
 * - messages being uploaded are limited apart, and the ones over the limit are
 *   not read until there is room (HTTP/2 flow control holds the client);
 * - a message has to arrive in receiveTimeoutMs and be at most 16 MB once
 *   decompressed (grpc-js stops inflating there) and 100 000 records;
 * - two messages are inflated at a time, and the inflated ones waiting to be
 *   stored are bounded in bytes;
 * - large exports are stored one after the other, or their decoded form does
 *   not fit in memory;
 * - a stream the server has answered is closed, or grpc-js would keep the part
 *   of a message it received for as long as the client holds the stream open.
 */
import * as grpc from '@grpc/grpc-js';
import net from 'node:net';
import http2 from 'node:http2';
import { GrpcStatusError, toGrpcStatus } from './status.js';
import { measureExport } from './shape.js';
import { exportCost, ingestMemory, type IngestMemory } from '../memory-budget.js';
import { Turns, KeyedTurns } from './turns.js';
import { Connections } from './connections.js';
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
  authTimeoutMs?: number;
  shutdownGraceMs?: number;
  /** Shared with HTTP unless a test gives its own. */
  memory?: IngestMemory;
}

export interface OtlpGrpcServer {
  port: number;
  stats(): { connections: number; requests: number };
  /** The certificate for the connections opened from now on. */
  reloadTls(tls: { cert: Buffer; key: Buffer }): void;
  /** Takes no more calls, waits for the ones in progress, then closes. */
  close(): Promise<void>;
}

export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_CONNECTIONS = 500;
export const DEFAULT_MAX_CONCURRENT_REQUESTS = 16;
const MAX_STREAMS_PER_CONNECTION = 16;
const RECEIVE_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 5 * 60_000;
const AUTH_TIMEOUT_MS = 10_000;
const MAX_UNKNOWN_PER_ADDRESS = 50;
/** Within the 10 seconds Docker gives by default, with the flushes after it. */
const SHUTDOWN_GRACE_MS = 5000;
/** For the last answers to leave before the connections are closed. */
const SHUTDOWN_FLUSH_MS = 100;
/** Messages inflated at once: each can reach 16 MB from a few kB. */
const MAX_INFLATING = 2;
/** What one export may hold: 12 times the batch of a default collector. */
export const MAX_RECORDS = 100_000;
const MAX_MESSAGES = 1_000_000;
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
  /** Gives back the room of its inflated messages. */
  held: Array<() => void>;
  /** The message is here: no longer one of the uploads. */
  uploaded(): void;
  /** Gives back everything the call holds. */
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
    authTimeoutMs = AUTH_TIMEOUT_MS,
    shutdownGraceMs = SHUTDOWN_GRACE_MS,
  } = options;
  // One organization cannot take every slot from the others, whatever the number of its projects.
  const maxPerOrganization = Math.max(1, Math.floor((maxConcurrentRequests * 3) / 4));
  const maxAuthenticating = maxConcurrentRequests * 4;
  const memory = options.memory ?? ingestMemory;
  // A message being uploaded is up to 16 MB that nothing has counted yet: fewer on a small server.
  const maxUploads = Math.min(
    Math.max(1, Math.ceil(maxConcurrentRequests / 2)),
    Math.max(2, Math.floor(memory.budget / (32 * 1024 * 1024)))
  );
  const uploads = new Turns(maxUploads);
  const uploadsOf = new KeyedTurns(Math.max(1, Math.ceil(maxUploads / 2)));
  const inflating = new Turns(MAX_INFLATING);
  const connections = new Connections({
    maxConnections,
    authTimeoutMs,
    maxUnknownPerAddress: MAX_UNKNOWN_PER_ADDRESS,
  });

  const calls = new WeakMap<grpc.Metadata, CallState>();
  const perOrganization = new Map<string, number>();
  let requests = 0;
  let authenticating = 0;
  let closing = false;

  function takeSlot(state: CallState, organizationId: string): void {
    const count = perOrganization.get(organizationId) ?? 0;
    if (requests >= maxConcurrentRequests || count >= maxPerOrganization) throw busy();
    requests++;
    perOrganization.set(organizationId, count + 1);
    let taken = true;
    state.release = () => {
      if (!taken) return;
      taken = false;
      state.uploaded();
      state.held.splice(0).forEach((free) => free());
      requests--;
      const left = perOrganization.get(organizationId)! - 1;
      if (left === 0) perOrganization.delete(organizationId);
      else perOrganization.set(organizationId, left);
    };
  }

  /** Waits for a place among the uploads, first of its organization. */
  async function takeUpload(state: CallState, organizationId: string): Promise<void> {
    const own = await uploadsOf.take(organizationId, TURN_WAIT_MS);
    if (!own) throw busy();
    const free = state.ended ? null : await uploads.take(1, TURN_WAIT_MS);
    if (!free || state.ended) {
      free?.();
      own();
      throw busy();
    }
    let taken = true;
    state.uploaded = () => {
      if (!taken) return;
      taken = false;
      free();
      own();
    };
  }

  const signalOf = new Map(Object.entries(OTLP_METHODS).map(([signal, path]) => [path, signal as OtlpSignal]));

  /**
   * Puts inflating under the limits. decompressMessage is private to grpc-js,
   * and runs when a whole message has arrived (a test holds it).
   */
  function boundInflating(call: unknown, state: CallState): void {
    const base = call as { decompressMessage(message: Buffer, encoding: string): Buffer | Promise<Buffer> };
    const inflate = base.decompressMessage.bind(base);
    base.decompressMessage = async (message, encoding) => {
      state.uploaded();
      const free = encoding === 'identity' ? undefined : await inflating.take(1, TURN_WAIT_MS);
      // Thrown as a status: grpc-js answers the call with it.
      if (free === null || state.ended) {
        free?.();
        throw toGrpcStatus(busy());
      }
      try {
        const bytes = await inflate(message, encoding);
        const room = state.ended ? null : memory.tryBytes(bytes.length);
        if (!room) throw toGrpcStatus(busy());
        state.held.push(room);
        return bytes;
      } finally {
        free?.();
      }
    };
  }

  const admission: grpc.ServerInterceptor = (method, call) => {
    const state: CallState = {
      received: false,
      processing: false,
      ended: false,
      held: [],
      uploaded: () => {},
      release: () => {},
    };
    boundInflating(call, state);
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
      const { remoteAddress, remotePort } = call.getConnectionInfo();
      authenticating++;
      try {
        const origin = { signal: signalOf.get(method.path)!, peer: remoteAddress ?? '' };
        state.identity = await deps.authenticate(metadata, origin);
      } finally {
        authenticating--;
      }
      connections.authenticated(`${remoteAddress}:${remotePort}`);
      if (state.ended) return false;
      takeSlot(state, state.identity.organizationId);
      await takeUpload(state, state.identity.organizationId);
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
            state.uploaded();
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
    const cost = exportCost(message.length, shape);
    if (memory.tooLarge(cost)) {
      throw new GrpcStatusError(grpc.status.RESOURCE_EXHAUSTED, 'Too much in one export for this server: send smaller batches');
    }
    const free = await memory.take(cost, TURN_WAIT_MS);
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

  const injectorFor = (tls: OtlpGrpcOptions['tls']) =>
    server.createConnectionInjector(
      tls
        ? grpc.ServerCredentials.createSsl(null, [{ cert_chain: tls.cert, private_key: tls.key }])
        : grpc.ServerCredentials.createInsecure()
    );
  let injector = injectorFor(options.tls);
  // The ones of earlier certificates keep their open connections.
  const injectors = [injector];

  // The listener is ours: grpc-js has no limit on connections.
  const listener = net.createServer({ noDelay: true }, (socket) => {
    socket.on('error', () => {});
    if (connections.accept(socket)) injector.injectConnection(socket);
  });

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
    for (const each of injectors) each.drain(shutdownGraceMs);
    // Calls are waited for, connections are not: a silent one would hold the
    // process until it is killed, before it has written what it buffers.
    const deadline = Date.now() + shutdownGraceMs;
    while ((requests > 0 || authenticating > 0) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, SHUTDOWN_FLUSH_MS));
    connections.destroyAll();
    server.forceShutdown();
  }

  return {
    port: (listener.address() as net.AddressInfo).port,
    stats: () => ({ connections: connections.size, requests }),
    reloadTls: (tls) => {
      injector = injectorFor(tls);
      injectors.push(injector);
    },
    close: () => (closed ??= shutdown()),
  };
}
