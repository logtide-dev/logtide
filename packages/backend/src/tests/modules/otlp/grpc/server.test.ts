/**
 * The transport against clients that behave badly. No database: who the caller
 * is and what is stored are stand-ins.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as grpc from '@grpc/grpc-js';
import http2 from 'node:http2';
import net from 'node:net';
import protobuf from 'protobufjs/minimal.js';
import { gzipSync } from 'node:zlib';
import {
  startOtlpGrpcServer,
  type OtlpGrpcOptions,
  type OtlpGrpcServer,
} from '../../../../modules/otlp/grpc/server.js';
import { GrpcStatusError } from '../../../../modules/otlp/grpc/status.js';
import { IngestMemory } from '../../../../modules/otlp/memory-budget.js';
import { StorageUnavailableError } from '../../../../modules/ingestion/storage-write.js';
import { call, connect, PATHS } from './client.js';

const GZIP = { 'grpc.default_compression_algorithm': grpc.compressionAlgorithms.gzip };
const KEY = { 'x-api-key': 'good' };

const servers: OtlpGrpcServer[] = [];
const clients: grpc.Client[] = [];
const sockets: Array<{ destroy(): void }> = [];

async function setup(options: Partial<OtlpGrpcOptions> = {}, store?: (body: Buffer) => Promise<void>) {
  const received: Buffer[] = [];
  const handle = async (body: Buffer) => {
    await store?.(body);
    received.push(body);
    return new Uint8Array();
  };
  const server = await startOtlpGrpcServer(
    {
      authenticate: async (metadata) => {
        const key = String(metadata.get('x-api-key')[0] ?? '');
        if (!key.startsWith('good')) throw new GrpcStatusError(grpc.status.UNAUTHENTICATED, 'Invalid API key');
        // good-a and good-b are two organizations.
        return { projectId: key, organizationId: key };
      },
      handlers: { logs: handle, traces: handle, metrics: handle },
    },
    { host: '127.0.0.1', port: 0, ...options }
  );
  servers.push(server);
  return { server, received };
}

function client(port: number, options: grpc.ChannelOptions = {}) {
  const c = connect(port, options);
  clients.push(c);
  return c;
}

/** A frame of the gRPC protocol; `length` can lie about what follows. */
function frame(payload: Buffer, compressed = false, length = payload.length): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt8(compressed ? 1 : 0, 0);
  header.writeUInt32BE(length, 1);
  return Buffer.concat([header, payload]);
}

/** Opens a call by hand, to send what a gRPC library would not. */
function rawCall(port: number, headers: Record<string, string> = {}) {
  const session = http2.connect(`http://127.0.0.1:${port}`);
  session.on('error', () => {});
  sockets.push(session);
  const stream = session.request({
    ':method': 'POST',
    ':path': PATHS.logs,
    'content-type': 'application/grpc+proto',
    te: 'trailers',
    ...headers,
  });
  stream.on('error', () => {});
  stream.resume();
  const status = new Promise<number | null>((resolve) => {
    const read = (h: http2.IncomingHttpHeaders) => {
      if (h['grpc-status'] !== undefined) resolve(Number(h['grpc-status']));
    };
    stream.on('response', read);
    stream.on('trailers', read);
    stream.on('close', () => resolve(null));
  });
  const closed = new Promise<void>((resolve) => stream.on('close', () => resolve()));
  return { session, stream, status, closed };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await wait(10);
  }
}

afterEach(async () => {
  clients.splice(0).forEach((c) => c.close());
  sockets.splice(0).forEach((s) => s.destroy());
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

describe('OTLP gRPC server', () => {
  it('hands the bytes of each signal to its service, plain or gzip', async () => {
    const { server, received } = await setup();
    for (const path of Object.values(PATHS)) {
      expect((await call(client(server.port), path, Buffer.from('abc'), KEY)).code).toBe(grpc.status.OK);
      expect((await call(client(server.port, GZIP), path, Buffer.alloc(5000, 7), KEY)).code).toBe(grpc.status.OK);
    }
    expect(received.map((b) => b.length)).toEqual([3, 5000, 3, 5000, 3, 5000]);
  });

  it('refuses a caller without a key before taking the message', async () => {
    const { server, received } = await setup();
    const result = await call(client(server.port), PATHS.logs, Buffer.alloc(1024 * 1024), {});
    expect(result.code).toBe(grpc.status.UNAUTHENTICATED);
    const raw = rawCall(server.port);
    raw.stream.write(frame(Buffer.alloc(100), false, 1000));
    expect(await raw.status).toBe(grpc.status.UNAUTHENTICATED);
    // The stream is closed by the server although the client never finished.
    await raw.closed;
    expect(received).toHaveLength(0);
    expect(server.stats().requests).toBe(0);
  });

  it('answers UNIMPLEMENTED for another method', async () => {
    const { server } = await setup();
    const result = await call(client(server.port), '/opentelemetry.proto.Nope/Export', Buffer.from('a'), KEY);
    expect(result.code).toBe(grpc.status.UNIMPLEMENTED);
  });

  it('refuses a gzip message that is over 16 MB once decompressed', async () => {
    const { server, received } = await setup();
    const bomb = Buffer.alloc(17 * 1024 * 1024);
    const result = await call(client(server.port, GZIP), PATHS.logs, bomb, KEY);
    expect(result.code).toBe(grpc.status.RESOURCE_EXHAUSTED);
    expect(result.retrySeconds).toBeNull();
    expect(received).toHaveLength(0);
    await until(() => server.stats().requests === 0);
  });

  it('takes a message of almost 16 MB', async () => {
    const { server, received } = await setup();
    const result = await call(client(server.port, GZIP), PATHS.logs, Buffer.alloc(16 * 1024 * 1024), KEY);
    expect(result.code).toBe(grpc.status.OK);
    expect(received[0].length).toBe(16 * 1024 * 1024);
  });

  it('refuses a message announced over 16 MB before reading it', async () => {
    const { server, received } = await setup();
    const raw = rawCall(server.port, KEY);
    raw.stream.write(frame(Buffer.alloc(10), false, 2 ** 31));
    expect(await raw.status).toBe(grpc.status.RESOURCE_EXHAUSTED);
    await raw.closed;
    expect(received).toHaveLength(0);
  });

  it('never decompresses a second time', async () => {
    const { server, received } = await setup();
    const inner = gzipSync(Buffer.alloc(1024));
    await call(client(server.port), PATHS.logs, inner, KEY);
    expect(received[0]).toEqual(inner);
  });

  it('stores nothing of a call cut halfway and frees it', async () => {
    const { server, received } = await setup();
    const raw = rawCall(server.port, KEY);
    raw.stream.write(frame(Buffer.alloc(1000), false, 100_000));
    await until(() => server.stats().requests === 1);
    raw.session.destroy();
    await until(() => server.stats().requests === 0 && server.stats().connections === 0);
    expect(received).toHaveLength(0);
  });

  it('stores nothing of a message that ends short', async () => {
    const { server, received } = await setup();
    const raw = rawCall(server.port, KEY);
    raw.stream.end(frame(Buffer.alloc(1000), false, 100_000));
    expect(await raw.status).not.toBe(grpc.status.OK);
    expect(received).toHaveLength(0);
  });

  it('asks a slow sender to send again and closes its stream', async () => {
    const { server, received } = await setup({ receiveTimeoutMs: 200 });
    const raw = rawCall(server.port, KEY);
    raw.stream.write(frame(Buffer.alloc(1000), false, 100_000));
    expect(await raw.status).toBe(grpc.status.UNAVAILABLE);
    await raw.closed;
    await until(() => server.stats().requests === 0);
    expect(received).toHaveLength(0);
  });

  it('closes the stream of a call whose deadline passed before its message', async () => {
    const { server } = await setup();
    const raw = rawCall(server.port, { ...KEY, 'grpc-timeout': '100m' });
    raw.stream.write(frame(Buffer.alloc(1000), false, 100_000));
    expect(await raw.status).toBe(grpc.status.DEADLINE_EXCEEDED);
    await raw.closed;
    await until(() => server.stats().requests === 0);
  });

  it('turns away what is over the limit of calls at once, to be sent again', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const { server, received } = await setup({ maxConcurrentRequests: 4 }, () => gate);
    const c = client(server.port);
    // Three of one organization (its share of four), one of another.
    const first = ['good-a', 'good-a', 'good-a', 'good-b'].map((key) => call(c, PATHS.logs, Buffer.from('a'), { 'x-api-key': key }));
    await until(() => server.stats().requests === 4);
    const over = await call(c, PATHS.logs, Buffer.from('a'), { 'x-api-key': 'good-c' });
    expect(over.code).toBe(grpc.status.UNAVAILABLE);
    expect(over.retrySeconds).toBe(1);
    open();
    expect((await Promise.all(first)).map((r) => r.code)).toEqual([0, 0, 0, 0]);
    expect(received).toHaveLength(4);
    await until(() => server.stats().requests === 0);
  });

  it('leaves room to other organizations', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const { server } = await setup({ maxConcurrentRequests: 4 }, () => gate);
    const c = client(server.port);
    const first = [1, 2, 3].map(() => call(c, PATHS.logs, Buffer.from('a'), { 'x-api-key': 'good-a' }));
    await until(() => server.stats().requests === 3);
    expect((await call(c, PATHS.logs, Buffer.from('a'), { 'x-api-key': 'good-a' })).code).toBe(grpc.status.UNAVAILABLE);
    const other = call(c, PATHS.logs, Buffer.from('a'), { 'x-api-key': 'good-b' });
    open();
    expect((await other).code).toBe(grpc.status.OK);
    await Promise.all(first);
  });

  it('keeps the slot of a call that is being stored after the client left', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const { server, received } = await setup({}, () => gate);
    const c = client(server.port);
    const pending = call(c, PATHS.logs, Buffer.from('a'), KEY, { deadline: Date.now() + 200 });
    expect((await pending).code).toBe(grpc.status.DEADLINE_EXCEEDED);
    expect(server.stats().requests).toBe(1);
    open();
    await until(() => server.stats().requests === 0);
    expect(received).toHaveLength(1);
  });

  /** An export of `count` empty log records: 2 bytes each. */
  const emptyRecords = (count: number) => {
    const scope = protobuf.Writer.create();
    for (let i = 0; i < count; i++) scope.uint32(18).bytes(new Uint8Array());
    const resource = protobuf.Writer.create().uint32(18).bytes(scope.finish()).finish();
    return Buffer.from(protobuf.Writer.create().uint32(10).bytes(resource).finish());
  };

  it('refuses more than 100 000 records, whatever their size', async () => {
    const { server, received } = await setup();
    expect((await call(client(server.port), PATHS.logs, emptyRecords(100_000), KEY)).code).toBe(grpc.status.OK);
    const over = await call(client(server.port), PATHS.logs, emptyRecords(100_001), KEY);
    expect(over).toMatchObject({ code: grpc.status.RESOURCE_EXHAUSTED, retrySeconds: null });
    expect(received).toHaveLength(1);
  });

  it('processes large messages one at a time and turns away those there is no memory for', async () => {
    let running = 0;
    let most = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    // Room for one export of 15 MB.
    const { server, received } = await setup({ memory: new IngestMemory(80 * 1024 * 1024) }, async () => {
      most = Math.max(most, ++running);
      await gate;
      running--;
    });
    const big = () => call(client(server.port, GZIP), PATHS.logs, Buffer.alloc(15 * 1024 * 1024), KEY);
    const calls = [big(), big()];
    await wait(500);
    const third = await big();
    expect(third).toMatchObject({ code: grpc.status.UNAVAILABLE, retrySeconds: 1 });
    open();
    expect((await Promise.all(calls)).map((r) => r.code)).toEqual([0, 0]);
    expect(most).toBe(1);
    expect(received).toHaveLength(2);
  });

  it('does not store a message whose caller left while it waited', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const { server, received } = await setup({ memory: new IngestMemory(80 * 1024 * 1024) }, () => gate);
    const first = call(client(server.port, GZIP), PATHS.logs, Buffer.alloc(15 * 1024 * 1024), KEY);
    await until(() => server.stats().requests === 1);
    await wait(300);
    const second = await call(client(server.port, GZIP), PATHS.logs, Buffer.alloc(15 * 1024 * 1024), KEY, {
      deadline: Date.now() + 1000,
    });
    expect(second.code).toBe(grpc.status.DEADLINE_EXCEEDED);
    // For the server to see the call end.
    await wait(300);
    open();
    expect((await first).code).toBe(grpc.status.OK);
    await until(() => server.stats().requests === 0);
    expect(received).toHaveLength(1);
  });

  it('refuses for good an export this server could never hold', async () => {
    const { server, received } = await setup({ memory: new IngestMemory(1024 * 1024) });
    const result = await call(client(server.port), PATHS.logs, emptyRecords(10_000), KEY);
    expect(result).toMatchObject({ code: grpc.status.RESOURCE_EXHAUSTED, retrySeconds: null });
    expect((await call(client(server.port), PATHS.logs, emptyRecords(10), KEY)).code).toBe(grpc.status.OK);
    expect(received).toHaveLength(1);
  });

  it('refuses metadata of 200 KB and keeps serving', async () => {
    const { server, received } = await setup();
    const huge = await call(client(server.port), PATHS.logs, Buffer.from('a'), { ...KEY, big: 'x'.repeat(200_000) });
    expect(huge.code).not.toBe(grpc.status.OK);
    expect((await call(client(server.port), PATHS.logs, Buffer.from('a'), KEY)).code).toBe(grpc.status.OK);
    expect(received).toHaveLength(1);
  });

  it('limits the connections', async () => {
    const { server } = await setup({ maxConnections: 5 });
    const open = Array.from({ length: 30 }, () => {
      const socket = net.connect(server.port, '127.0.0.1');
      socket.on('error', () => {});
      sockets.push(socket);
      return socket;
    });
    await until(() => open.filter((s) => s.destroyed || s.readableEnded).length >= 25 || server.stats().connections === 5);
    expect(server.stats().connections).toBeLessThanOrEqual(5);
  });

  it('closes a connection left without calls', async () => {
    const { server } = await setup({ idleTimeoutMs: 200 });
    const socket = net.connect(server.port, '127.0.0.1');
    socket.on('error', () => {});
    socket.resume();
    sockets.push(socket);
    await until(() => server.stats().connections === 1);
    await until(() => server.stats().connections === 0);
  });

  it('survives garbage on the port', async () => {
    const { server } = await setup();
    const socket = net.connect(server.port, '127.0.0.1');
    socket.on('error', () => {});
    socket.end('GET / HTTP/1.1\r\n\r\n\u0000\u0001garbage');
    sockets.push(socket);
    await wait(100);
    expect((await call(client(server.port), PATHS.logs, Buffer.from('a'), KEY)).code).toBe(grpc.status.OK);
  });

  const silent = (port: number) =>
    new Promise<net.Socket>((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => resolve(socket));
      socket.on('error', () => resolve(socket));
      socket.resume();
      sockets.push(socket);
    });

  it('serves a client with a key while 500 silent connections are open', async () => {
    const { server, received } = await setup({ maxConnections: 500 });
    await Promise.all(Array.from({ length: 500 }, () => silent(server.port)));
    expect((await call(client(server.port), PATHS.logs, Buffer.from('a'), KEY)).code).toBe(grpc.status.OK);
    expect(received).toHaveLength(1);
  });

  it('closes a connection that shows no key in time, and keeps one that did', async () => {
    const { server } = await setup({ authTimeoutMs: 300 });
    await silent(server.port);
    const c = client(server.port);
    expect((await call(c, PATHS.logs, Buffer.from('a'), KEY)).code).toBe(grpc.status.OK);
    await wait(600);
    expect(server.stats().connections).toBe(1);
    const wrong = rawCall(server.port, { 'x-api-key': 'bad' });
    expect(await wrong.status).toBe(grpc.status.UNAUTHENTICATED);
    await wait(600);
    expect(server.stats().connections).toBe(1);
  });

  it('keeps few connections without a key for each address', async () => {
    const { server } = await setup();
    await Promise.all(Array.from({ length: 120 }, () => silent(server.port)));
    await until(() => server.stats().connections <= 50);
  });

  it('inflates few messages at once and holds few of them', async () => {
    // 16 messages of 16 kB, each almost 16 MB once inflated.
    // Slow to store, so the inflated messages would pile up.
    const memory = new IngestMemory(2 ** 31, 32 * 1024 * 1024);
    const { server, received } = await setup({ memory }, () => wait(1000));
    const frameOf = frame(gzipSync(Buffer.alloc(16 * 1024 * 1024 - 1024)), true);
    const sessions = [0, 1].map(() => {
      const session = http2.connect(`http://127.0.0.1:${server.port}`);
      session.on('error', () => {});
      sockets.push(session);
      return session;
    });
    const statuses: number[] = [];
    const done = Array.from({ length: 16 }, (_, i) => {
      const stream = sessions[i % 2].request({
        ':method': 'POST',
        ':path': PATHS.logs,
        'content-type': 'application/grpc+proto',
        te: 'trailers',
        'grpc-encoding': 'gzip',
        'x-api-key': i % 2 ? 'good-a' : 'good-b',
      });
      stream.on('error', () => {});
      stream.resume();
      const read = (h: http2.IncomingHttpHeaders) => {
        if (h['grpc-status'] !== undefined) statuses.push(Number(h['grpc-status']));
      };
      stream.on('response', read);
      stream.on('trailers', read);
      stream.end(frameOf);
      return new Promise((resolve) => stream.on('close', resolve));
    });
    await Promise.all(done);
    // Two of 16 MB fit in what may be held: the others are asked to send again.
    expect(received.length).toBeGreaterThan(0);
    expect(received.length).toBeLessThan(16);
    expect(statuses.filter((c) => c !== grpc.status.OK)).toEqual(
      Array(16 - received.length).fill(grpc.status.UNAVAILABLE)
    );
    await until(() => server.stats().requests === 0);
  });

  it('reads a few messages at once, and the others after them', async () => {
    const { server, received } = await setup({ maxConcurrentRequests: 4 });
    const c = client(server.port);
    const results = await Promise.all([1, 2, 3].map(() => call(c, PATHS.logs, Buffer.alloc(300_000, 1), KEY)));
    expect(results.map((r) => r.code)).toEqual([0, 0, 0]);
    expect(received).toHaveLength(3);
  });

  it('leaves room to another organization when unfinished uploads pile up', async () => {
    const { server } = await setup();
    const unfinished = (key: string, count: number) => {
      for (let i = 0; i < count; i++) rawCall(server.port, { 'x-api-key': key }).stream.write(frame(Buffer.alloc(0), false, 100));
    };
    unfinished('good-a', 12);
    await until(() => server.stats().requests === 12);
    expect((await call(client(server.port), PATHS.logs, Buffer.from('a'), { 'x-api-key': 'good-b' })).code).toBe(grpc.status.OK);
  });

  it('does not wait for a connection without calls when it stops', async () => {
    const { server } = await setup();
    await silent(server.port);
    await call(client(server.port), PATHS.logs, Buffer.from('a'), KEY);
    const started = Date.now();
    await server.close();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('allows few streams at once on a connection', async () => {
    const { server } = await setup();
    const raw = rawCall(server.port, KEY);
    await new Promise<void>((resolve) => raw.session.once('remoteSettings', () => resolve()));
    expect(raw.session.remoteSettings.maxConcurrentStreams).toBe(16);
  });

  it('answers UNAVAILABLE with a delay when storage fails', async () => {
    const { server } = await setup({}, async () => {
      throw new StorageUnavailableError();
    });
    const result = await call(client(server.port), PATHS.logs, Buffer.from('a'), KEY);
    expect(result).toMatchObject({ code: grpc.status.UNAVAILABLE, retrySeconds: 5 });
  });

  it('finishes the calls in progress when it stops', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const { server, received } = await setup({}, () => gate);
    const pending = call(client(server.port), PATHS.logs, Buffer.from('a'), KEY);
    await until(() => server.stats().requests === 1);
    const closing = server.close();
    await wait(50);
    open();
    expect((await pending).code).toBe(grpc.status.OK);
    await closing;
    expect(received).toHaveLength(1);
    expect((await call(client(server.port), PATHS.logs, Buffer.from('a'), KEY)).code).toBe(grpc.status.UNAVAILABLE);
  });

  it('does not wait for ever when it stops', async () => {
    const { server } = await setup({ shutdownGraceMs: 200 }, () => new Promise<void>(() => {}));
    const pending = call(client(server.port), PATHS.logs, Buffer.from('a'), KEY);
    await until(() => server.stats().requests === 1);
    await server.close();
    expect((await pending).code).not.toBe(grpc.status.OK);
  });

  it('rejects when the port is taken', async () => {
    const taken = net.createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', () => resolve()));
    const { port } = taken.address() as net.AddressInfo;
    await expect(setup({ port })).rejects.toMatchObject({ code: 'EADDRINUSE' });
    taken.close();
  });
});
