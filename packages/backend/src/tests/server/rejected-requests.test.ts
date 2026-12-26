/**
 * A request that was turned away must stop there. Sending an answer takes a moment (the onSend hooks
 * are async), and a hook that sends without returning the reply lets Fastify carry on meanwhile: the
 * next hook may answer again.
 */
import crypto from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const seen = vi.hoisted(() => ({
  answered: new WeakSet<object>(),
  ranAfterAnswer: [] as string[],
  routes: [] as Array<{ method: string; url: string }>,
}));

// The real Fastify, with a look at what runs after an answer was sent.
vi.mock('fastify', async (importOriginal) => {
  const original = await importOriginal<typeof import('fastify')>();
  const watched = (options: Parameters<typeof original.default>[0]) => {
    const app = original.default(options) as unknown as FastifyInstance;
    app.addHook('onRequest', async (request, reply) => {
      const send = reply.send;
      reply.send = function (this: FastifyReply, payload?: unknown) {
        seen.answered.add(request);
        return send.call(this, payload);
      } as typeof reply.send;
    });
    // Slower to send than today, so that the outcome does not hang on how many hooks there are.
    for (let i = 0; i < 20; i++) app.addHook('onSend', async (_request, _reply, payload) => payload);
    app.addHook('onRoute', (route) => {
      for (const method of [route.method].flat()) {
        if (!(route as { websocket?: boolean }).websocket) seen.routes.push({ method, url: route.url });
      }
      const handler = route.handler;
      route.handler = function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
        if (seen.answered.has(request)) seen.ranAfterAnswer.push(`${request.method} ${route.url}`);
        return handler.call(this, request, reply);
      } as typeof handler;
    });
    return app;
  };
  return { ...original, default: watched, fastify: watched };
});

const { reservoirReady } = await import('../../database/reservoir.js');
const { build } = await import('../../server.js');
const { createTestApiKey } = await import('../helpers/factories.js');

const warnings: string[] = [];
let app: FastifyInstance;

beforeAll(async () => {
  await reservoirReady;
  const stream = new Writable({
    write(chunk, _encoding, done) {
      warnings.push(String(chunk));
      done();
    },
  });
  app = (await build({ logger: { level: 'warn', stream } })) as unknown as FastifyInstance;
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('a rejected request', () => {
  it.each([
    ['no credentials', async () => ({ url: '/nothing-here', status: 401 })],
    ['an unknown session token', async () => ({ url: '/nothing-here', headers: { authorization: 'Bearer nope' }, status: 401 })],
    ['an unknown session token in the address', async () => ({ url: '/nothing-here?token=nope', status: 401 })],
    ['an unknown stream ticket', async () => ({ url: '/nothing-here?ticket=nope', status: 401 })],
    ['an unknown API key', async () => ({ url: '/nothing-here', headers: { 'x-api-key': 'lp_nope' }, status: 401 })],
    ['an API key used from elsewhere', async () => {
      const key = await createTestApiKey({ allowedOrigins: ['203.0.113.7'] });
      return { url: '/nothing-here', headers: { 'x-api-key': key.plainKey }, status: 403 };
    }],
  ])('is answered once with %s', async (_name, prepare) => {
    const { url, headers, status } = (await prepare()) as { url: string; headers?: Record<string, string>; status: number };
    warnings.length = 0;
    const response = await app.inject({ method: 'GET', url, headers });
    await settle();
    expect(response.statusCode).toBe(status);
    expect(warnings).toEqual([]);
  });

  it.each([
    ['no credentials', {}],
    ['an unknown session token', { authorization: 'Bearer nope' }],
    ['an unknown API key', { 'x-api-key': 'lp_nope' }],
  ])('never reaches a route with %s', async (_name, headers) => {
    seen.ranAfterAnswer.length = 0;
    warnings.length = 0;
    const routes = seen.routes.filter((r) => r.method !== 'HEAD' && r.method !== 'OPTIONS' && !r.url.includes('*'));
    expect(routes.length).toBeGreaterThan(200);
    for (const { method, url } of routes) {
      const path = url.replace(/:[A-Za-z]+/g, () => crypto.randomUUID());
      await Promise.race([
        app.inject({ method: method as 'GET', url: path, headers, ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }) }),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    }
    await settle();
    expect(seen.ranAfterAnswer).toEqual([]);
    expect(warnings.filter((line) => /already sent|after they are sent/.test(line))).toEqual([]);
  }, 180_000);
});
