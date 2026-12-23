/** Senders that stop, crawl or leave give back what they hold. Real sockets, no database. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import net, { type AddressInfo } from 'node:net';
import { ABANDONED_MS, boundBodies, jsonText, UPLOAD_STEP_MS } from '../../../modules/otlp/bound.js';
import { IngestMemory } from '../../../modules/otlp/memory-budget.js';

const MB = 1024 * 1024;
const LARGE = MB;
const close: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(close.splice(0).map((end) => end()));
});

const soon = (check: () => void, timeout = 3000) => expect.poll(() => (check(), true), { timeout }).toBe(true);
const pause = (ms: number) => new Promise((resolve) => setImmediate(() => setTimeout(resolve, ms)));

async function server(memory = new IngestMemory(2 ** 30)) {
  let held = 0;
  const takeBytes = memory.takeBytes.bind(memory);
  memory.takeBytes = async (...args) => {
    const free = await takeBytes(...args);
    if (!free) return null;
    held++;
    let taken = true;
    return () => {
      if (taken) held--;
      taken = false;
      free();
    };
  };
  let looked = 0;
  let finish = () => {};
  let working = 0;
  const work = async () => {
    working++;
    await new Promise<void>((resolve) => (finish = resolve));
    return { ok: true };
  };

  const app = Fastify();
  boundBodies(app, memory);
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, async (request: FastifyRequest, body: Buffer) =>
    JSON.parse(await jsonText(request, body))
  );
  // The lookups of the real server, before any body is read.
  app.addHook('onRequest', async (request) => {
    const key = request.headers['x-api-key'];
    if (key) Object.assign(request, { authenticated: true, apiKeyId: key });
    if (request.url === '/looked-up') {
      looked++;
      await pause(150);
    }
  });
  await app.register(multipart, { limits: { fileSize: 2 * MB } });
  app.post('/ok', async () => ({ ok: true }));
  app.post('/plain', (_request, reply) => {
    reply.hijack();
    reply.raw.end('ok');
  });
  app.post('/looked-up', async () => ({ ok: true }));
  app.post('/work', work);
  app.post('/hijacked', async (_request, reply) => {
    reply.hijack();
    await work();
  });
  app.post('/upload', { config: { multipartLimit: 3 * MB } }, async (request) => {
    const file = await request.file();
    return { size: (await file!.toBuffer()).length };
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const sockets: net.Socket[] = [];
  close.push(() => {
    sockets.forEach((socket) => socket.destroy());
    finish();
    return app.close();
  });

  const send = (path: string, length: number | string, body: string | Buffer = '', headers = 'content-type: application/json\r\n') => {
    const socket = net.connect((app.server.address() as AddressInfo).port, '127.0.0.1');
    sockets.push(socket);
    const got = { text: '', ended: false };
    socket.on('data', (chunk) => (got.text += chunk));
    socket.on('error', () => {});
    socket.on('close', () => (got.ended = true));
    socket.write(`POST ${path} HTTP/1.1\r\nHost: a\r\ncontent-length: ${length}\r\n${headers}\r\n`);
    socket.write(body);
    return { socket, got };
  };
  return { send, held: () => held, looked: () => looked, working: () => working, finish: () => finish() };
}

const FORM = 'content-type: multipart/form-data; boundary=xx\r\n';
const formStart = '--xx\r\ncontent-disposition: form-data; name="file"; filename="a.map"\r\n\r\n';
const formEnd = '\r\n--xx--\r\n';

describe('a sender that left', () => {
  it('takes no room when it left before the body was asked for', async () => {
    const { send, held, looked } = await server();
    const { socket } = send('/looked-up', LARGE);
    await soon(() => expect(looked()).toBe(1));
    socket.destroy();
    await pause(400);
    expect(held()).toBe(0);
  });

  it.each(['/work', '/hijacked'])('keeps its room until the work for it ends (%s)', async (path) => {
    const { send, held, working, finish } = await server();
    const { socket } = send(path, 2, '{}');
    await soon(() => expect(working()).toBe(1));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    socket.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    vi.advanceTimersByTime(10 * 60_000);
    expect(held()).toBe(1);
    finish();
    vi.useRealTimers();
    await soon(() => expect(held()).toBe(0));
  });

  it('gives its room back with an answer that is not waited for', async () => {
    const { send, held } = await server();
    const { socket, got } = send('/plain', 2, '{}');
    await soon(() => expect(got.text).toContain('ok'));
    socket.destroy();
    await soon(() => expect(held()).toBe(0));
  });

  it('gives its room back in the end when the work never ends', async () => {
    const { send, held, working } = await server();
    const { socket } = send('/work', 2, '{}');
    await soon(() => expect(working()).toBe(1));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    socket.destroy();
    await vi.waitUntil(() => vi.getTimerCount() > 0, { interval: 5 });
    vi.advanceTimersByTime(ABANDONED_MS);
    expect(held()).toBe(0);
  });
});

describe('a sender that stops', () => {
  it.each([
    ['a small body', '/ok', 1000, '{', undefined],
    ['a large body', '/ok', LARGE, '{', undefined],
    ['an upload', '/upload', LARGE, formStart, FORM],
  ])('is let go of: %s', async (_name, path, length, body, headers) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { send, held } = await server();
    const { got } = send(path, length, body, headers);
    await soon(() => expect(held()).toBe(1));
    vi.advanceTimersByTime(UPLOAD_STEP_MS + 1000);
    await soon(() => expect(got.ended).toBe(true));
    await soon(() => expect(held()).toBe(0));
  });

  it('is not let go of while its upload goes on', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { send, held } = await server();
    const part = Buffer.alloc(500 * 1024, 'a');
    const { socket, got } = send('/upload', formStart.length + 3 * part.length + formEnd.length, formStart, FORM);
    await soon(() => expect(held()).toBe(1));
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => socket.write(part, resolve));
      for (let n = 0; n < 200; n++) await new Promise((resolve) => setImmediate(resolve));
      vi.advanceTimersByTime(UPLOAD_STEP_MS);
    }
    socket.write(formEnd);
    await soon(() => expect(got.text).toContain(`{"size":${3 * part.length}}`));
    await soon(() => expect(held()).toBe(0));
  });
});

describe('the length of an upload', () => {
  it('is refused above what the route takes, before anything is read', async () => {
    const { send, held } = await server();
    const { got } = send('/upload', 3 * MB + 1, '', FORM);
    await soon(() => expect(got.text).toContain('413'));
    expect(held()).toBe(0);
  });
});

describe('the share of one sender', () => {
  it('leaves room for the large bodies of others', async () => {
    const { send, held } = await server(new IngestMemory(2 ** 30, 4 * MB));
    const key = (name: string) => `content-type: application/json\r\nx-api-key: ${name}\r\n`;
    for (let i = 0; i < 4; i++) send('/ok', LARGE, '{', key('a'));
    await soon(() => expect(held()).toBe(2));
    const body = `{"a":"${'a'.repeat(LARGE / 2)}"}`;
    const { got } = send('/ok', body.length, body, key('b'));
    await soon(() => expect(got.text).toContain('200 OK'), 2000);
    expect(held()).toBe(2);
  });

  it('holds for small bodies too, and one body over it does not keep out the others', async () => {
    const memory = new IngestMemory(2 ** 30, 4 * MB);
    const small = 256 * 1024;
    for (let i = 0; i < 4; i++) expect(await memory.takeBytes(small, 20, true, 'a')).not.toBeNull();
    expect(await memory.takeBytes(small, 20, true, 'a')).toBeNull();
    const free = await memory.takeBytes(50 * MB, 20, true, 'b');
    expect(free).not.toBeNull();
    expect(await memory.takeBytes(LARGE, 20, true, 'b')).toBeNull();
    expect(await memory.takeBytes(LARGE, 20, true, 'c')).not.toBeNull();
    free!();
    expect(await memory.takeBytes(LARGE, 20, true, 'b')).not.toBeNull();
  });
});
