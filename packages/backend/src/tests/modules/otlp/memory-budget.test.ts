/** The exports in hand over HTTP stay within a budget. No database. */
import { describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { boundBodies, boundMemory, jsonText } from '../../../modules/otlp/bound.js';
import { IngestMemory, jsonCost } from '../../../modules/otlp/memory-budget.js';
import { measureJson } from '../../../utils/json-bounds.js';

/** The JSON parser of the server. */
const parseJson = (scope: FastifyInstance) => {
  scope.removeContentTypeParser('application/json');
  scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, async (request: FastifyRequest, body: Buffer) =>
    JSON.parse(await jsonText(request, body))
  );
};

const records = (n: number) =>
  JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: Array.from({ length: n }, () => ({})) }] }] });

async function app(memory: IngestMemory, work: () => Promise<void> = async () => {}) {
  const fastify = Fastify();
  await fastify.register(async (scope) => {
    boundMemory(scope, 'logs', memory);
    parseJson(scope);
    scope.post('/x', async () => {
      await work();
      return { ok: true };
    });
  });
  await fastify.ready();
  const send = (n: number) =>
    fastify.inject({ method: 'POST', url: '/x', payload: records(n), headers: { 'content-type': 'application/json' } });
  return { fastify, send };
}

describe('memory of OTLP/HTTP exports', async () => {
  const ONE = jsonCost(records(1000).length, await measureJson(Buffer.from(records(1000))));

  it('refuses for good what could never fit', async () => {
    const { fastify, send } = await app(new IngestMemory(ONE - 1));
    expect((await send(1000)).statusCode).toBe(413);
    expect((await send(10)).statusCode).toBe(200);
    await fastify.close();
  });

  it('processes alone what is over the budget but within what one may cost', async () => {
    const { fastify, send } = await app(new IngestMemory(ONE / 2, undefined, ONE * 2));
    expect((await send(1000)).statusCode).toBe(200);
    await fastify.close();
  });

  it('processes one after the other what does not fit together, and gives the room back', async () => {
    let running = 0;
    let most = 0;
    const { fastify, send } = await app(new IngestMemory(ONE + 1000), async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 100));
      running--;
    });
    const results = await Promise.all([send(1000), send(1000), send(1000)]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(most).toBe(1);
    await fastify.close();
  });

  it('does not read more large bodies than there is room for, and lets small ones by', async () => {
    const memory = new IngestMemory(2 ** 30, 1024 * 1024);
    const free = await memory.takeBytes(1024 * 1024, 100);
    expect(await memory.takeBytes(512 * 1024, 50)).toBeNull();
    expect(memory.tryBytes(512 * 1024)).toBeNull();
    expect(await memory.takeBytes(1000, 50)).not.toBeNull();
    free!();
    expect(await memory.takeBytes(512 * 1024, 50)).not.toBeNull();
  });

  it('asks to send again when no room comes in time', async () => {
    const memory = new IngestMemory(ONE + 1000);
    const free = memory.hold(ONE + 1000);
    const { fastify, send } = await app(memory);
    const res = await send(1000);
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    free();
    expect((await send(1000)).statusCode).toBe(200);
    await fastify.close();
  }, 20_000);
});

describe('room for any body', () => {
  const body = JSON.stringify({ a: new Array(200_000).fill({}) });

  /** Counts what is taken and not given back. */
  async function server(memory: IngestMemory) {
    let held = 0;
    const count = (free: (() => void) | null) => {
      if (!free) return null;
      held++;
      let taken = true;
      return () => {
        if (taken) held--;
        taken = false;
        free();
      };
    };
    const take = memory.take.bind(memory);
    const takeBytes = memory.takeBytes.bind(memory);
    memory.take = async (...args) => count(await take(...args));
    memory.takeBytes = async (...args) => count(await takeBytes(...args));

    const fastify = Fastify();
    boundBodies(fastify, memory);
    parseJson(fastify);
    let finish = () => {};
    let started = () => {};
    const working = new Promise<void>((resolve) => (started = resolve));
    fastify.post('/ok', async () => ({ ok: true }));
    fastify.post('/fails', async () => {
      throw new Error('storage');
    });
    fastify.post('/checked', { schema: { body: { type: 'object', required: ['b'] } } }, async () => ({ ok: true }));
    fastify.post('/hijacked', async (_request, reply) => {
      reply.hijack();
      reply.raw.end('ok');
    });
    fastify.post('/slow', async () => {
      started();
      await new Promise<void>((resolve) => (finish = resolve));
      return { ok: true };
    });
    fastify.post('/before', { preHandler: async () => (started(), new Promise((resolve) => setTimeout(resolve, 100))) }, async () => ({ ok: true }));
    await fastify.listen({ port: 0, host: '127.0.0.1' });
    const request = (path: string, payload: string, length = payload.length) => {
      const sent = http.request({
        port: (fastify.server.address() as AddressInfo).port, host: '127.0.0.1', path, method: 'POST', agent: false,
        headers: { 'content-type': 'application/json', 'content-length': length },
      });
      sent.on('error', () => {});
      return sent;
    };
    const post = (path: string, payload = body) =>
      new Promise<number>((resolve) => {
        request(path, payload).on('response', (res) => (res.resume(), res.on('end', () => resolve(res.statusCode!)))).end(payload);
      });
    return { fastify, request, post, working, finish: () => finish(), held: () => held };
  }
  const soon = (check: () => void) => expect.poll(() => (check(), true), { timeout: 3000 }).toBe(true);

  it.each([
    ['an answer', '/ok', body, 200],
    ['an error of the handler', '/fails', body, 500],
    ['a body the schema refuses', '/checked', body, 400],
    ['a body that is not JSON', '/ok', body.slice(0, -1), 500],
    ['an answer written by the handler itself', '/hijacked', body, 200],
  ])('is given back after %s', async (_name, path, payload, status) => {
    const { fastify, post, held } = await server(new IngestMemory(2 ** 30));
    expect(await post(path, payload)).toBe(status);
    await soon(() => expect(held()).toBe(0));
    await fastify.close();
  });

  it('is given back when the client leaves while it sends', async () => {
    const { fastify, request, held } = await server(new IngestMemory(2 ** 30));
    const sent = request('/ok', body);
    sent.write(body.slice(0, 1000));
    await soon(() => expect(held()).toBe(1));
    sent.destroy();
    await soon(() => expect(held()).toBe(0));
    await fastify.close();
  });

  it('is given back when the client leaves before the handler', async () => {
    const { fastify, request, held, working } = await server(new IngestMemory(2 ** 30));
    const sent = request('/before', body);
    sent.end(body);
    await working;
    sent.destroy();
    await soon(() => expect(held()).toBe(0));
    await fastify.close();
  });

  it('is kept for a client that left until the work for it ends', async () => {
    const { fastify, request, held, working, finish } = await server(new IngestMemory(2 ** 30));
    const sent = request('/slow', body);
    sent.end(body);
    await working;
    sent.destroy();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(held()).toBe(2);
    finish();
    await soon(() => expect(held()).toBe(0));
    await fastify.close();
  });

  it('is there for small bodies while large ones wait', async () => {
    const memory = new IngestMemory(64 * 1024 * 1024);
    const free = memory.hold(2 ** 30);
    const { fastify, post } = await server(memory);
    const large = post('/ok');
    expect(await post('/ok', '{"a":1}')).toBe(200);
    free();
    expect(await large).toBe(200);
    await fastify.close();
  });

  it('is not taken from known senders by the ones that are not signed in', async () => {
    const memory = new IngestMemory(2 ** 30, 32 * 1024 * 1024);
    expect(await memory.takeBytes(2 ** 30, 50, false)).not.toBeNull();
    expect(await memory.takeBytes(1024 * 1024, 50, false)).toBeNull();
    expect(await memory.takeBytes(16 * 1024 * 1024, 50)).not.toBeNull();
  });
});
