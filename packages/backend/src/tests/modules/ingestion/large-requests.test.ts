// What one request may cost the others. No database: the service is a fake.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const ingestLogs = vi.hoisted(() => vi.fn());
vi.mock('../../../modules/ingestion/service.js', () => ({ ingestionService: { ingestLogs } }));

import ingestionRoutes from '../../../modules/ingestion/routes.js';

const good = { service: 'api', level: 'info', message: 'x' };
const many = <T>(n: number, item: T): T[] => new Array(n).fill(item);
const ndjson = (logs: unknown[]) => logs.map((l) => JSON.stringify(l)).join('\n');

describe('large ingestion requests', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ bodyLimit: 50 * 1024 * 1024 });
    app.decorateRequest('projectId', '');
    app.addHook('onRequest', async (request) => { (request as any).projectId = 'p1'; });
    await app.register(ingestionRoutes);
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    ingestLogs.mockReset();
    ingestLogs.mockImplementation(async (logs: unknown[]) => ({ received: logs.length, rejected: [] }));
  });

  const post = (url: string, payload: unknown, type = 'application/json') =>
    app.inject({ method: 'POST', url, headers: { 'content-type': type }, payload: typeof payload === 'string' ? payload : JSON.stringify(payload) });

  /** How often the event loop got a turn while the request was served. */
  async function turnsDuring<T>(work: () => Promise<T>): Promise<{ turns: number; result: T }> {
    let turns = 0;
    let done = false;
    const tick = () => {
      if (done) return;
      turns++;
      setImmediate(tick);
    };
    setImmediate(tick);
    const result = await work();
    done = true;
    return { turns, result };
  }

  it('takes a large honest array whole, giving way while it reads it', async () => {
    const { turns, result } = await turnsDuring(() => post('/api/v1/ingest', many(60_000, good)));
    expect(result.statusCode).toBe(200);
    expect(result.json().received).toBe(60_000);
    expect(turns).toBeGreaterThan(5);
  });

  it.each([
    ['an array', () => post('/api/v1/ingest', many(100_001, good))],
    ['wrapped arrays', () => post('/api/v1/ingest', [{ logs: many(60_000, good) }, { logs: many(60_000, good) }])],
    ['NDJSON', () => post('/api/v1/ingest/single', ndjson(many(100_001, good)), 'application/x-ndjson')],
    ['NDJSON sent as JSON', () => post('/api/v1/ingest/single', ndjson(many(100_001, good)))],
  ])('refuses more than the limit in %s and says how to split', async (_name, send) => {
    const res = await send();
    expect(res.statusCode).toBe(413);
    expect(res.body).toContain('smaller batches');
    expect(ingestLogs).not.toHaveBeenCalled();
  });

  it('lists only the first invalid logs and counts them all', async () => {
    const res = await post('/api/v1/ingest', [good, ...many(5000, {}), good]);
    expect(res.statusCode).toBe(200);
    expect(res.json().received).toBe(2);
    expect(res.json().rejected).toHaveLength(100);
    expect(res.json().rejectedCount).toBe(5000);
  });

  it('keeps reading a batch where valid and invalid logs are mixed', async () => {
    const res = await post('/api/v1/ingest', many(15_000, [{}, good, {}]).flat());
    expect(res.json().received).toBe(15_000);
    expect(res.json().rejectedCount).toBe(30_000);
  });

  it('keeps the good logs that come after many bad ones', async () => {
    const res = await post('/api/v1/ingest', [good, ...many(20_000, {}), ...many(40_000, good)]);
    expect(res.json().received).toBe(40_001);
    expect(res.json().rejectedCount).toBe(20_000);
  });

  it('keeps a good log that comes after ten thousand bad ones, giving way while it reads', async () => {
    const { turns, result } = await turnsDuring(() => post('/api/v1/ingest', [...many(30_000, { message: 'x', time: 'never' }), good]));
    expect(result.statusCode).toBe(200);
    expect(result.json().received).toBe(1);
    expect(result.json().rejectedCount).toBe(30_000);
    expect(turns).toBeGreaterThan(5);
  });

  it('refuses an oversized {"logs": []} without reading its items', async () => {
    const res = await post('/api/v1/ingest', { logs: many(5000, {}) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('Validation error');
    expect(res.body.length).toBeLessThan(1000);
    expect(ingestLogs).not.toHaveBeenCalled();
  });
});
