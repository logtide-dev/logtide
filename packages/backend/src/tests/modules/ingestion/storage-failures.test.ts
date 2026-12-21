import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

const { queued } = vi.hoisted(() => ({ queued: [] as Array<{ queue: string; data: any; options: any }> }));
vi.mock('../../../queue/connection.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createQueue: (queue: string) => ({
    add: async (_name: string, data: unknown, options: unknown) => {
      queued.push({ queue, data, options });
      return {};
    },
  }),
}));

import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { apiKeysService } from '../../../modules/api-keys/service.js';
import { metering, type MeteringEvent } from '../../../modules/metering/index.js';
import { pipelineService } from '../../../modules/log-pipeline/service.js';
import { receiversService } from '../../../modules/receivers/service.js';
import { notificationPublisher } from '../../../modules/streaming/index.js';
import { processReceiverEvent } from '../../../queue/jobs/receiver-event.js';
import { createTestContext } from '../../helpers/factories.js';

type Write = 'ingestReturning' | 'ingestSpans' | 'ingestMetrics';
const BILLED = /^(logs|spans|metrics)\.ingested/;
const nowNs = () => String(Date.now() * 1_000_000);
const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });

/** n records in the body of each entry, `bad` is the text of the first one. */
const native = (n: number, bad = 'm0') =>
  Array.from({ length: n }, (_, i) => ({
    time: new Date().toISOString(),
    service: 'api',
    level: 'error',
    message: `m${i} uid=user${i}`,
    metadata: { i, text: i === 0 ? bad : `m${i}` },
  }));
const ndjson = (n: number) => native(n).map((l) => JSON.stringify(l)).join('\n');
const otlpLogs = (n: number, bad = 'm0') => ({
  resourceLogs: [{
    resource: { attributes: [attr('service.name', 'api')] },
    scopeLogs: [{ logRecords: Array.from({ length: n }, (_, i) => ({
      timeUnixNano: nowNs(), severityNumber: 9, body: { stringValue: `m${i}` }, attributes: [attr('text', i === 0 ? bad : 'ok')],
    })) }],
  }],
});
const otlpTraces = (n: number, bad = 'm0') => ({
  resourceSpans: [{
    resource: { attributes: [attr('service.name', 'api')] },
    scopeSpans: [{ spans: Array.from({ length: n }, (_, i) => ({
      traceId: String(i + 1).padStart(32, 'a'), spanId: String(i + 1).padStart(16, 'b'), name: `op${i}`, kind: 2,
      startTimeUnixNano: nowNs(), endTimeUnixNano: nowNs(), attributes: [attr('text', i === 0 ? bad : 'ok')],
    })) }],
  }],
});
const otlpMetrics = (n: number, bad = 'm0') => ({
  resourceMetrics: [{
    resource: { attributes: [attr('service.name', 'api')] },
    scopeMetrics: [{ metrics: [{ name: 'cpu', gauge: { dataPoints: Array.from({ length: n }, (_, i) => ({
      timeUnixNano: nowNs(), asDouble: i, attributes: [attr('text', i === 0 ? bad : 'ok')],
    })) } }] }],
  }],
});

const ENTRIES: Array<[name: string, url: string, write: Write, body: (n: number) => unknown, type?: string]> = [
  ['a single log', '/api/v1/ingest/single', 'ingestReturning', () => native(1)[0]],
  ['NDJSON', '/api/v1/ingest/single', 'ingestReturning', ndjson, 'application/x-ndjson'],
  ['a batch', '/api/v1/ingest', 'ingestReturning', (n) => ({ logs: native(n) })],
  ['an array', '/api/v1/ingest', 'ingestReturning', (n) => native(n)],
  ['OTLP logs', '/v1/otlp/logs', 'ingestReturning', (n) => otlpLogs(n)],
  ['OTLP traces', '/v1/otlp/traces', 'ingestSpans', (n) => otlpTraces(n)],
  ['OTLP metrics', '/v1/otlp/metrics', 'ingestMetrics', (n) => otlpMetrics(n)],
];

describe('writes the storage does not confirm', () => {
  let app: FastifyInstance;
  let apiKey: string;
  let organizationId: string;
  let projectId: string;
  let events: MeteringEvent[];

  beforeAll(async () => {
    app = await build();
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(async () => {
    await db.deleteFrom('log_identifiers').execute();
    const ctx = await createTestContext();
    apiKey = ctx.apiKey.plainKey;
    organizationId = ctx.organization.id;
    projectId = ctx.project.id;
    queued.length = 0;
    events = [];
    vi.spyOn(metering, 'record').mockImplementation((e) => void events.push(e));
    vi.spyOn(notificationPublisher, 'publishLogIngestion').mockResolvedValue(undefined as never);
  });
  afterEach(() => vi.restoreAllMocks());

  const post = (url: string, body: unknown, type = 'application/json') =>
    app.inject({
      method: 'POST',
      url,
      headers: { 'x-api-key': apiKey, 'content-type': type },
      payload: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const answerOf = (write: Write, answer: (rows: any[]) => unknown) =>
    vi.spyOn(reservoir, write).mockImplementation((async (rows: any[]) => answer(rows)) as never);
  const down = (rows: any[]) => ({
    ingested: 0, failed: rows.length, durationMs: 1, rows: [], errors: [{ index: 0, error: 'connect ECONNREFUSED' }],
  });
  const settle = () => new Promise((r) => setTimeout(r, 50));
  const storageFailures = () =>
    events.filter((e) => e.type === 'ingestion.storage_failed').map((e) => [e.quantity, e.metadata]);

  describe.each(ENTRIES)('%s', (name, url, write, body, type) => {
    it.each([
      ['the engine reports the failure', down],
      ['the engine throws', () => { throw new Error('connection terminated'); }],
    ])('asks to send again when %s', async (_case, answer) => {
      answerOf(write, answer);
      const upsert = vi.spyOn(reservoir, 'upsertTraces');
      const res = await post(url, body(2), type);
      await settle();

      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.body).not.toMatch(/ECONNREFUSED|terminated/);
      expect(queued).toEqual([]);
      expect(upsert).not.toHaveBeenCalled();
      expect(notificationPublisher.publishLogIngestion).not.toHaveBeenCalled();
      expect(events.filter((e) => BILLED.test(e.type))).toEqual([]);
      expect(storageFailures()).toEqual([[name === 'a single log' ? 1 : 2, expect.objectContaining({ reason: 'unavailable' })]]);
    });

    it('asks to send again when the API key cannot be checked', async () => {
      vi.spyOn(apiKeysService, 'verifyApiKey').mockRejectedValue(new Error('connection terminated'));
      const res = await post(url, body(2), type);
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
    });
  });

  it.each(ENTRIES.filter(([name]) => name.startsWith('OTLP')))('%s: a body that is not OTLP is still a 400', async (_name, url) => {
    expect((await post(url, '{not json')).statusCode).toBe(400);
  });

  it('the text of a database error, which can quote a row, is in no log', async () => {
    const printed: unknown[] = [];
    for (const method of ['error', 'warn', 'log'] as const) vi.spyOn(console, method).mockImplementation((...args) => void printed.push(...args));
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { printed.push(String(chunk)); return true; });
    answerOf('ingestReturning', () => { throw Object.assign(new Error('invalid input hunter2'), { code: '22P99' }); });
    const thrown = await post('/api/v1/ingest', { logs: native(1) });
    answerOf('ingestReturning', (rows) => ({ ...down(rows), errors: [{ index: 0, error: 'invalid input hunter2', code: '22P99' }] }));
    const reported = await post('/api/v1/ingest', { logs: native(1) });
    stdout.mockRestore();
    expect([thrown.statusCode, reported.statusCode]).toEqual([503, 503]);
    expect(printed.map(String).join('\n')).toContain('22P99');
    expect(JSON.stringify([printed.map(String), events, thrown.body, reported.body])).not.toContain('hunter2');
  });

  describe('a part is stored', () => {
    const partial = (refused: boolean) => (rows: any[]) => ({
      ingested: rows.length - 1,
      failed: 1,
      durationMs: 1,
      unstored: [{ index: 0, refused }],
      rows: rows.slice(1).map((r, i) => ({ ...r, id: `00000000-0000-4000-8000-00000000000${i}` })),
    });

    it('logs: the rest goes on paired with its own fields, identifiers and bytes', async () => {
      await pipelineService.create({ organizationId, projectId, name: 'p', steps: [{ type: 'grok', pattern: 'uid=user%{INT:n:int}' }] });
      const valid = native(3);
      answerOf('ingestReturning', partial(false));
      const res = await post('/api/v1/ingest', [{ message: 5 }, ...valid]);
      await vi.waitFor(() => expect(queued.filter((q) => q.queue === 'exception-parsing')).toHaveLength(1));

      // Position 0 does not validate, so the log the storage lost is number 1.
      expect(res.json()).toMatchObject({ received: 2, rejected: [{ index: 1, reason: 'storage_failed' }] });
      const sigma = queued.find((q) => q.queue === 'sigma-detection')!.data.logs;
      expect(sigma.map((l: any) => [l.id.at(-1), l.message, l.metadata.n])).toEqual([
        ['0', 'm1 uid=user1', 1],
        ['1', 'm2 uid=user2', 2],
      ]);
      await vi.waitFor(async () => {
        const ids = await db.selectFrom('log_identifiers').select(['log_id', 'identifier_value']).where('project_id', '=', projectId).execute();
        expect(ids.map((i) => [i.log_id.at(-1), i.identifier_value]).sort()).toEqual([['0', 'user1'], ['1', 'user2']]);
      });
      expect(events.find((e) => e.type === 'logs.ingested.events')?.quantity).toBe(2);
      const bytes = events.find((e) => e.type === 'logs.ingested.bytes')!.quantity;
      expect(bytes).toBeLessThan(Buffer.byteLength(JSON.stringify(valid)));
      expect(storageFailures()).toEqual([[1, { signal: 'logs', reason: 'partial' }]]);
    });

    it.each([
      ['/v1/otlp/logs', 'ingestReturning', otlpLogs(3), { rejectedLogRecords: 1, errorMessage: 'storage_refused' }],
      ['/v1/otlp/traces', 'ingestSpans', otlpTraces(3), { rejectedSpans: 1, errorMessage: '1 span not stored' }],
      ['/v1/otlp/metrics', 'ingestMetrics', otlpMetrics(3), { rejectedDataPoints: 1, errorMessage: '1 data point not stored' }],
    ] as const)('%s reports it as a partial success', async (url, write, body, partialSuccess) => {
      answerOf(write, partial(true));
      const upsert = vi.spyOn(reservoir, 'upsertTraces').mockResolvedValue(undefined);
      const res = await post(url, body);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ partialSuccess });
      expect(events.filter((e) => BILLED.test(e.type) && !e.type.endsWith('bytes')).map((e) => e.quantity)).toEqual([2]);
      if (write === 'ingestSpans') expect(upsert.mock.calls[0][0]).toHaveLength(2);
      expect(storageFailures()).toEqual([[1, expect.objectContaining({ reason: 'refused' })]]);
    });
  });

  it('spans are not billed twice when the trace summaries fail after them', async () => {
    vi.spyOn(reservoir, 'upsertTraces').mockRejectedValue(new Error('connection terminated'));
    const res = await post('/v1/otlp/traces', otlpTraces(2));
    expect(res.statusCode).toBe(503);
    expect(events.filter((e) => BILLED.test(e.type))).toEqual([]);
  });

  // A lone surrogate, as a text cut in the middle of an emoji leaves: jsonb does not take it.
  describe('one row the database cannot take does not stop the others', () => {
    const count = async (table: 'logs' | 'spans' | 'metrics') =>
      Number((await db.selectFrom(table).select((eb) => eb.fn.countAll<string>().as('n')).where('project_id', '=', projectId).executeTakeFirstOrThrow()).n);

    it('logs', async () => {
      const res = await post('/api/v1/ingest', { logs: native(5, 'cut \ud83d') });
      expect(res.json()).toMatchObject({ received: 4, rejected: [{ index: 0, reason: 'storage_refused' }] });
      expect(await count('logs')).toBe(4);
      expect(storageFailures()).toEqual([[1, { signal: 'logs', reason: 'refused' }]]);
    });

    it('a batch of refused logs only is answered, not retried for ever', async () => {
      const res = await post('/api/v1/ingest/single', native(1, 'cut \ud83d')[0]);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ received: 0, rejected: [{ index: 0, reason: 'storage_refused' }] });
      expect(queued).toEqual([]);
    });

    it('spans', async () => {
      const res = await post('/v1/otlp/traces', otlpTraces(5, 'cut \ud83d'));
      expect(res.json()).toEqual({ partialSuccess: { rejectedSpans: 1, errorMessage: '1 span not stored' } });
      expect(await count('spans')).toBe(4);
    });

    it('metrics', async () => {
      const res = await post('/v1/otlp/metrics', otlpMetrics(5, 'cut \ud83d'));
      expect(res.json()).toEqual({ partialSuccess: { rejectedDataPoints: 1, errorMessage: '1 data point not stored' } });
      expect(await count('metrics')).toBe(4);
    });
  });

  describe('receiver events', () => {
    async function event() {
      const receiver = await receiversService.createReceiver({ projectId, name: 'in', adapterType: 'generic' });
      const eventId = await receiversService.recordEvent(receiver.id, { msg: 'hello' });
      const status = async () => (await receiversService.getEventWithReceiver(eventId))!.status;
      const run = (attempt?: number) => processReceiverEvent({ id: 'j', name: 'process', data: { eventId, attempt } });
      const retries = () => queued.filter((q) => q.queue === 'receiver-events');
      return { eventId, status, run, retries };
    }

    it('stay pending and are tried again later', async () => {
      const e = await event();
      const write = answerOf('ingestReturning', down);
      await e.run();
      expect(await e.status()).toBe('pending');
      expect(e.retries()).toEqual([
        { queue: 'receiver-events', data: { eventId: e.eventId, attempt: 2 }, options: { delay: 5_000, maxAttempts: 1 } },
      ]);
      write.mockRestore();
      await e.run(2);
      expect(await e.status()).toBe('processed');
    });

    it('fail after the last attempt', async () => {
      const e = await event();
      answerOf('ingestReturning', down);
      await e.run(6);
      expect(await e.status()).toBe('failed');
      expect(e.retries()).toEqual([]);
    });
  });
});
