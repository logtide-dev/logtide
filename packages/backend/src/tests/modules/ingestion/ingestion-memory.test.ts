// /ingest in the memory budget of the exports. No database: the service is a fake.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const ingestLogs = vi.hoisted(() => vi.fn(async (logs: unknown[]) => ({ received: logs.length, rejected: [] })));
vi.mock('../../../modules/ingestion/service.js', () => ({ ingestionService: { ingestLogs } }));
const budget = vi.hoisted(() => ({ take: null as null | ((cost: number) => Promise<(() => void) | null>), given: 0, taken: 0 }));
vi.mock('../../../modules/otlp/memory-budget.js', async (original) => {
  const actual = await original<typeof import('../../../modules/otlp/memory-budget.js')>();
  const memory = new actual.IngestMemory(8 * 1024 * 1024);
  const take = memory.take.bind(memory);
  memory.take = async (cost: number, waitMs: number) => {
    if (budget.take) return budget.take(cost);
    const free = await take(cost, waitMs);
    budget.taken++;
    return free && (() => { budget.given++; free(); });
  };
  return { ...actual, ingestMemory: memory };
});

import ingestionRoutes from '../../../modules/ingestion/routes.js';

const good = { service: 'api', level: 'info', message: 'x' };

describe('ingestion and the memory of the server', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify({ bodyLimit: 50 * 1024 * 1024 });
    app.decorateRequest('projectId', '');
    app.addHook('onRequest', async (request) => { (request as any).projectId = 'p1'; });
    await app.register(ingestionRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  const post = (payload: unknown) =>
    app.inject({ method: 'POST', url: '/api/v1/ingest', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(payload) });

  it('takes room for a request and gives it back with the answer', async () => {
    expect((await post({ logs: [good] })).statusCode).toBe(200);
    expect((await post([good, good])).statusCode).toBe(200);
    expect(budget.given).toBe(budget.taken);
    expect(budget.taken).toBe(2);
  });

  it('asks the sender to come again when there is no room', async () => {
    ingestLogs.mockClear();
    budget.take = async () => null;
    const res = await post([good]);
    budget.take = null;
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(ingestLogs).not.toHaveBeenCalled();
  });

  it('refuses a batch this server could never hold, saying to split it', async () => {
    const res = await post(new Array(20_000).fill(good));
    expect(res.statusCode).toBe(413);
    expect(res.json().message).toContain('smaller batches');
  });
});
