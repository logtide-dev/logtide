// What the native routes answer about logs they leave out. No database: the service is a fake.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const ingestLogs = vi.hoisted(() => vi.fn());
vi.mock('../../../modules/ingestion/service.js', () => ({ ingestionService: { ingestLogs } }));

import ingestionRoutes from '../../../modules/ingestion/routes.js';

const good = (message: string) => ({ service: 'api', level: 'info', message });
const noMessage = { service: 'api', level: 'info' };
const ndjson = (logs: unknown[]) => logs.map((l) => JSON.stringify(l)).join('\n');

describe('native ingestion routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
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

  const post = (url: string, body: unknown, type = 'application/json') =>
    app.inject({ method: 'POST', url, headers: { 'content-type': type }, payload: typeof body === 'string' ? body : JSON.stringify(body) });
  const stored = () => ingestLogs.mock.calls[0][0].map((l: { message: string }) => l.message);

  const WAYS: Array<[string, (logs: unknown[]) => ReturnType<typeof post>]> = [
    ['an array', (logs) => post('/api/v1/ingest', logs)],
    ['wrapped arrays', (logs) => post('/api/v1/ingest', [{ logs: logs.slice(0, 2) }, { logs: logs.slice(2) }])],
    ['NDJSON', (logs) => post('/api/v1/ingest/single', ndjson(logs), 'application/x-ndjson')],
    ['NDJSON sent as JSON', (logs) => post('/api/v1/ingest/single', ndjson(logs))],
  ];

  describe.each(WAYS)('%s', (_name, send) => {
    it('lists the invalid logs, with the field that is wrong', async () => {
      const res = await send([good('a'), noMessage, good('b'), { ...good('c'), service: 'x'.repeat(101) }]);
      expect(res.statusCode).toBe(200);
      expect(stored()).toEqual(['a', 'b']);
      expect(res.json()).toEqual({
        received: 2,
        rejected: [
          { index: 1, reason: 'invalid', detail: expect.stringMatching(/^message: /) },
          { index: 3, reason: 'invalid', detail: expect.stringMatching(/^service: /) },
        ],
        timestamp: expect.any(String),
      });
    });

    it('lists them together with the ones the storage refuses, each at its own position', async () => {
      ingestLogs.mockResolvedValue({ received: 1, rejected: [{ index: 1, reason: 'storage_refused' }, { index: null, reason: 'storage_failed' }] });
      const res = await send([noMessage, good('a'), good('b'), noMessage]);
      expect(res.json().rejected.map((r: any) => [r.index, r.reason])).toEqual([
        [0, 'invalid'], [2, 'storage_refused'], [3, 'invalid'], [undefined, 'storage_failed'],
      ]);
    });

    it('answers valid logs as before', async () => {
      const res = await send([good('a'), good('b')]);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ received: 2, timestamp: expect.any(String) });
    });

    it('is a 400 when no log is valid, as before', async () => {
      const res = await send([noMessage, noMessage]);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('Validation error');
      expect(ingestLogs).not.toHaveBeenCalled();
    });

    it('a log that cannot even be read costs only itself', async () => {
      const res = await send([good('a'), { ...good('b'), date: 'yesterday' }, good('c')]);
      expect(res.statusCode).toBe(200);
      expect(stored()).toEqual(['a', 'c']);
      expect(res.json().rejected).toEqual([{ index: 1, reason: 'invalid', detail: 'not a readable log' }]);
    });
  });

  it('NDJSON: a line that is JSON but no object costs only itself', async () => {
    const res = await post('/api/v1/ingest/single', ndjson([good('a'), null, 5]), 'application/x-ndjson');
    expect(res.statusCode).toBe(200);
    expect(res.json().rejected.map((r: any) => [r.index, r.reason])).toEqual([[1, 'invalid'], [2, 'invalid']]);
  });

  it('a single log that is not valid is a 400, one that is valid is stored', async () => {
    expect((await post('/api/v1/ingest/single', noMessage)).statusCode).toBe(400);
    expect((await post('/api/v1/ingest/single', { ...good('a'), date: 1e20 })).statusCode).toBe(400);
    expect((await post('/api/v1/ingest/single', good('a'))).json()).toEqual({ received: 1, timestamp: expect.any(String) });
  });

  it('the batch route still refuses the whole request, and stores nothing', async () => {
    const res = await post('/api/v1/ingest', { logs: [good('a'), noMessage] });
    expect(res.statusCode).toBe(400);
    expect(ingestLogs).not.toHaveBeenCalled();
  });
});
