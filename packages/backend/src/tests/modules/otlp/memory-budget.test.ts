/** The exports in hand over HTTP stay within a budget. No database. */
import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { boundMemory } from '../../../modules/otlp/bound.js';
import { exportCost, IngestMemory } from '../../../modules/otlp/memory-budget.js';

const records = (n: number) =>
  JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: Array.from({ length: n }, () => ({})) }] }] });

async function app(memory: IngestMemory, work: () => Promise<void> = async () => {}) {
  const fastify = Fastify();
  await fastify.register(async (scope) => {
    boundMemory(scope, 'logs', memory);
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

describe('memory of OTLP/HTTP exports', () => {
  const ONE = exportCost(records(1000).length, { records: 1000, messages: 4000 });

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
