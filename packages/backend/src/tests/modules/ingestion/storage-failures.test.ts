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
import { hooks, HookRejectionError } from '../../../hooks/index.js';
import { piiMaskingService } from '../../../modules/pii-masking/service.js';
import { ReceiversService } from '../../../modules/receivers/service.js';
import { processReceiverEvent, sweepReceiverEvents } from '../../../queue/jobs/receiver-event.js';
import { createTestContext } from '../../helpers/factories.js';
import { ingestRegexPool } from '../../../utils/regex/match-run.js';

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
  afterEach(() => {
    vi.restoreAllMocks();
    hooks.clear();
  });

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
      expect(res.json()).toMatchObject({ received: 2, rejected: [{ index: 0, reason: 'invalid' }, { index: 1, reason: 'storage_failed' }] });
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

  describe('spans whose trace summaries fail after them', () => {
    const billedSpans = () => events.filter((e) => e.type === 'spans.ingested').map((e) => e.quantity);
    const billedBytes = () => events.filter((e) => e.type === 'spans.ingested.bytes').map((e) => e.quantity);

    it('are billed once over all the tries, by an engine that knows them again', async () => {
      const body = otlpTraces(2);
      const more = otlpTraces(3);
      vi.spyOn(reservoir, 'upsertTraces').mockRejectedValueOnce(new Error('connection terminated')).mockRejectedValueOnce(new Error('connection terminated'));
      for (const status of [503, 503, 200, 200]) expect((await post('/v1/otlp/traces', body)).statusCode).toBe(status);
      expect(billedSpans()).toEqual([2]);
      expect(billedBytes()).toHaveLength(1);
      more.resourceSpans[0].scopeSpans[0].spans.splice(0, 2, ...body.resourceSpans[0].scopeSpans[0].spans);
      expect((await post('/v1/otlp/traces', more)).statusCode).toBe(200);
      expect(billedSpans()).toEqual([2, 1]);
    });

    it('are billed when the request goes through, by an engine that stores them again', async () => {
      answerOf('ingestSpans', (spans) => ({ ingested: spans.length, failed: 0, durationMs: 1 }));
      vi.spyOn(reservoir, 'upsertTraces').mockRejectedValueOnce(new Error('connection terminated')).mockResolvedValue({ refused: 0 });
      const body = otlpTraces(2);
      expect((await post('/v1/otlp/traces', body)).statusCode).toBe(503);
      expect(billedSpans()).toEqual([]);
      expect((await post('/v1/otlp/traces', body)).statusCode).toBe(200);
      expect(billedSpans()).toEqual([2]);
    });
  });

  describe('trace, span and session ids', () => {
    const ids = { trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), session_id: '11111111-1111-4111-8111-111111111111' };
    const log = (over: object = {}) => ({ ...native(1)[0], metadata: { k: 1 }, ...ids, ...over });

    it.each([
      ['a single log', '/api/v1/ingest/single', () => log(), undefined],
      ['NDJSON', '/api/v1/ingest/single', () => [log(), log()].map((l) => JSON.stringify(l)).join('\n'), 'application/x-ndjson'],
      ['a batch', '/api/v1/ingest', () => ({ logs: [log()] }), undefined],
      ['an array', '/api/v1/ingest', () => [log()], undefined],
      ['wrapped arrays', '/api/v1/ingest', () => [{ logs: [log()] }], undefined],
      ['a journald entry', '/api/v1/ingest', () => [log({ MESSAGE: 'x', PRIORITY: '3' })], undefined],
    ])('%s keeps them', async (_name, url, body, type) => {
      expect((await post(url, body(), type)).statusCode).toBe(200);
      const stored = await rows('logs');
      expect(stored.length).toBeGreaterThan(0);
      for (const row of stored) expect(row).toMatchObject(ids);
      expect(stored[0].metadata).not.toHaveProperty('trace_id');
    });

    it('one of another form does not cost the log, and stays readable', async () => {
      const res = await post('/api/v1/ingest', [log({ span_id: 'span-7', session_id: 42, trace_id: null }), log({ span_id: '' })]);
      expect(res.json()).toMatchObject({ received: 2 });
      const [odd] = (await rows('logs')).filter((l) => l.metadata.span_id);
      expect(odd).toMatchObject({ trace_id: null, span_id: null, session_id: null, metadata: { k: 1, span_id: 'span-7', session_id: 42 } });
    });
  });

  const rows = async <T extends 'logs' | 'spans' | 'metrics' | 'traces'>(table: T) =>
    (await db.selectFrom(table as 'spans').selectAll().where('project_id', '=', projectId).execute()) as any[];
  const deep = (levels: number) => JSON.parse('{"a":'.repeat(levels) + '1' + '}'.repeat(levels));

  // A lone surrogate, as a text cut in the middle of an emoji leaves: jsonb does not take it, nor a NUL.
  describe('texts the database does not take are stored clean', () => {
    it('logs, in the message, a value and a key', async () => {
      const [log] = native(1, 'cut \ud83d');
      const res = await post('/api/v1/ingest', { logs: [{ ...log, message: 'n\0ul \udc00', metadata: { ...log.metadata, 'k\0\ud83d': 1 } }] });
      expect(res.json()).toMatchObject({ received: 1 });
      expect(res.json().rejected).toBeUndefined();
      expect(await rows('logs')).toEqual([
        expect.objectContaining({ message: 'nul \ufffd', metadata: { i: 0, text: 'cut \ufffd', 'k\ufffd': 1 } }),
      ]);
    });

    it('masking sees the text as it is stored', async () => {
      await piiMaskingService.createRule(organizationId, { name: 'pw', displayName: 'pw', patternType: 'custom', regexPattern: 'password=\\S+', action: 'redact' });
      await post('/api/v1/ingest', { logs: [{ ...native(1)[0], message: 'pass\0word=hunter2' }] });
      expect(JSON.stringify([await rows('logs'), queued])).not.toContain('hunter2');
    });

    it('spans and metrics', async () => {
      expect((await post('/v1/otlp/traces', otlpTraces(2, 'cut \ud83d'))).json()).toEqual({ partialSuccess: { rejectedSpans: 0 } });
      expect((await rows('spans')).map((s) => s.attributes.text).sort()).toEqual(['cut \ufffd', 'ok']);
      expect((await post('/v1/otlp/metrics', otlpMetrics(2, 'cut \ud83d'))).json()).toMatchObject({ partialSuccess: { rejectedDataPoints: 0 } });
      expect((await rows('metrics')).map((m) => m.attributes.text).sort()).toEqual(['cut \ufffd', 'ok']);
    });
  });

  describe('a record nested over 100 levels is refused alone', () => {
    // As text: JSON.stringify overflows the stack on these itself.
    const withDeep = (body: unknown, text: string) => JSON.stringify(body).replace('"@deep"', () => text);
    const deepText = (levels: number) => '{"a":'.repeat(levels) + '1' + '}'.repeat(levels);
    const otlpDeep = (levels: number) =>
      '{"kvlistValue":{"values":[{"key":"a","value":'.repeat(levels) + '{"stringValue":"x"}' + '}]}}'.repeat(levels);

    it.each([101, 1_000, 5_000])('logs, %i levels', async (levels) => {
      const [good, bad] = native(2);
      const res = await post('/api/v1/ingest', withDeep({ logs: [{ ...bad, metadata: '@deep' }, good] }, deepText(levels)));
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ received: 1, rejected: [{ index: 0, reason: 'nested_too_deep' }] });
      expect(await rows('logs')).toHaveLength(1);
      expect(storageFailures()).toEqual([[1, { signal: 'logs', reason: 'refused' }]]);
    });

    it('100 levels are stored', async () => {
      const res = await post('/api/v1/ingest', { logs: [{ ...native(1)[0], metadata: deep(100) }] });
      expect(res.json()).toMatchObject({ received: 1 });
      expect(await rows('logs')).toHaveLength(1);
    });

    it.each([
      ['/v1/otlp/logs', () => { const b = otlpLogs(2); b.resourceLogs[0].scopeLogs[0].logRecords[0].attributes[0].value = '@deep' as never; return b; }, 'logs', { rejectedLogRecords: 1, errorMessage: 'nested_too_deep' }],
      ['/v1/otlp/traces', () => { const b = otlpTraces(2); b.resourceSpans[0].scopeSpans[0].spans[0].attributes[0].value = '@deep' as never; return b; }, 'spans', { rejectedSpans: 1, errorMessage: '1 span not stored' }],
      ['/v1/otlp/metrics', () => { const b = otlpMetrics(2); b.resourceMetrics[0].scopeMetrics[0].metrics[0].gauge.dataPoints[0].attributes[0].value = '@deep' as never; return b; }, 'metrics', { rejectedDataPoints: 1, errorMessage: '1 data point not stored' }],
    ] as const)('%s', async (url, body, table, partialSuccess) => {
      const res = await post(url, withDeep(body(), otlpDeep(3_000)));
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ partialSuccess });
      expect(await rows(table)).toHaveLength(1);
    });

    it.each([
      ['over the limit', () => deep(150)],
      ['a value that contains itself', () => { const loop: Record<string, unknown> = {}; loop.self = loop; return loop; }],
    ])('also when a hook makes it so: %s', async (_name, metadata) => {
      hooks.register('beforeIngest', async (ctx) => { ctx.records[1].metadata = metadata(); });
      const res = await post('/api/v1/ingest', { logs: native(3) });
      expect(res.json()).toMatchObject({ received: 2, rejected: [{ index: 1, reason: 'nested_too_deep' }] });
    });
  });

  it('a batch of refused logs only is answered, not retried for ever', async () => {
    const res = await post('/api/v1/ingest/single', { ...native(1)[0], metadata: deep(500) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ received: 0, rejected: [{ index: 0, reason: 'nested_too_deep' }] });
    expect(queued).toEqual([]);
  });

  it('nothing that fails after the write turns into a 503', async () => {
    vi.spyOn(metering, 'record').mockImplementation(() => { throw new RangeError('Maximum call stack size exceeded'); });
    vi.spyOn(notificationPublisher, 'publishLogIngestion').mockImplementation(() => { throw new Error('boom'); });
    for (const [url, body, table] of [['/api/v1/ingest', { logs: native(2) }, 'logs'], ['/v1/otlp/traces', otlpTraces(2), 'spans'], ['/v1/otlp/metrics', otlpMetrics(2), 'metrics']] as const) {
      expect((await post(url, body)).statusCode).toBe(200);
      expect(await rows(table)).toHaveLength(2);
    }
  });

  describe('the masking rules cannot be read', () => {
    it.each([
      ['/api/v1/ingest', { logs: native(2) }, 'logs'],
      ['/v1/otlp/logs', otlpLogs(2), 'logs'],
      ['/v1/otlp/traces', otlpTraces(2), 'spans'],
    ] as const)('%s asks to send again, and stores nothing', async (url, body, table) => {
      vi.spyOn(piiMaskingService as any, 'compileRules').mockRejectedValue(new Error('connect ECONNREFUSED'));
      const res = await post(url, body);
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(await rows(table)).toEqual([]);
    });
  });

  describe('there is no thread for a masking rule', () => {
    it.each([
      ['/api/v1/ingest', { logs: native(2) }, 'logs'],
      ['/v1/otlp/logs', otlpLogs(2, 'order 1234'), 'logs'],
      ['/v1/otlp/traces', otlpTraces(2, 'order 1234'), 'spans'],
    ] as const)('%s asks to send again, and stores nothing', async (url, body, table) => {
      await piiMaskingService.createRule(organizationId, { name: 'ids', displayName: 'ids', patternType: 'custom', regexPattern: '\\w*\\d+', action: 'redact' });
      vi.spyOn(ingestRegexPool, 'run').mockImplementation(async ({ values }) => ({
        outcome: 'overload', groups: [], found: values.map(() => undefined), elapsedMs: 0, waitedMs: 5_000,
      }));
      const res = await post(url, body);
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(await rows(table)).toEqual([]);
    });
  });

  describe('spans sent again', () => {
    const otherProject = async () => {
      const other = await createTestContext();
      return (body: unknown) => app.inject({ method: 'POST', url: '/v1/otlp/traces', headers: { 'x-api-key': other.apiKey.plainKey, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
    };
    const spanCounts = async () => (await rows('traces')).map((t) => t.span_count);
    const accepted = { partialSuccess: { rejectedSpans: 0 } };

    it('the answer was lost: accepted, stored and billed once', async () => {
      const body = otlpTraces(3);
      for (let i = 0; i < 3; i++) expect((await post('/v1/otlp/traces', body)).json()).toEqual(accepted);
      expect(await rows('spans')).toHaveLength(3);
      expect(await spanCounts()).toEqual([1, 1, 1]);
      expect(events.filter((e) => e.type === 'spans.ingested').map((e) => e.quantity)).toEqual([3]);
    });

    it('new spans of the batch go in with them', async () => {
      const body = otlpTraces(3);
      const first = structuredClone(body);
      first.resourceSpans[0].scopeSpans[0].spans.pop();
      await post('/v1/otlp/traces', first);
      expect((await post('/v1/otlp/traces', body)).json()).toEqual(accepted);
      expect(await rows('spans')).toHaveLength(3);
    });

    it('the summaries failed: 503, and the second try completes them', async () => {
      const body = otlpTraces(4);
      const spans = body.resourceSpans[0].scopeSpans[0].spans;
      for (const s of spans) s.traceId = spans[0].traceId;
      const upsert = vi.spyOn(reservoir, 'upsertTraces').mockRejectedValueOnce(new Error('connection terminated'));
      expect((await post('/v1/otlp/traces', body)).statusCode).toBe(503);
      expect(await rows('traces')).toEqual([]);
      expect((await post('/v1/otlp/traces', body)).json()).toEqual(accepted);
      expect(upsert).toHaveBeenCalledTimes(2);
      expect(await rows('spans')).toHaveLength(4);
      expect(await spanCounts()).toEqual([4]);
    });

    it('an id another project has is refused, and said so', async () => {
      const body = otlpTraces(2);
      expect((await (await otherProject())({ resourceSpans: [{ ...body.resourceSpans[0], scopeSpans: [{ spans: body.resourceSpans[0].scopeSpans[0].spans.slice(0, 1) }] }] })).json()).toEqual(accepted);
      expect((await post('/v1/otlp/traces', body)).json()).toEqual({
        partialSuccess: { rejectedSpans: 1, errorMessage: '1 span with the id and start time of a span of another project' },
      });
      expect(await rows('spans')).toHaveLength(1);
      expect(await spanCounts()).toEqual([1]);
      expect(storageFailures()).toEqual([[1, { signal: 'spans', reason: 'id_taken' }]]);
    });
  });

  it('a trace longer than 24.8 days, in one batch and over two', async () => {
    const day = 86_400_000;
    const at = (traceId: string, spanId: string, ms: number) => ({
      traceId: traceId.padStart(32, 'a'), spanId: spanId.padStart(16, 'b'), name: 'op', kind: 2,
      startTimeUnixNano: String(ms * 1_000_000), endTimeUnixNano: String((ms + 5) * 1_000_000), attributes: [],
    });
    const send = (...spans: unknown[]) => post('/v1/otlp/traces', { resourceSpans: [{ resource: { attributes: [attr('service.name', 'api')] }, scopeSpans: [{ spans }] }] });
    const now = Date.now();
    expect((await send(at('1', '1', now - 29 * day), at('1', '2', now), at('2', '3', now))).statusCode).toBe(200);
    expect((await send(at('3', '4', now - 29 * day))).statusCode).toBe(200);
    expect((await send(at('3', '5', now), at('4', '6', now))).statusCode).toBe(200);
    const traces = new Map((await rows('traces')).map((t) => [t.trace_id.at(-1), [t.duration_ms, t.span_count]]));
    expect(traces).toEqual(new Map([['1', [2147483647, 2]], ['2', [5, 1]], ['3', [2147483647, 2]], ['4', [5, 1]]]));
  });

  it('a summary the table can never hold is counted, and the request accepted', async () => {
    vi.spyOn(reservoir, 'upsertTraces').mockResolvedValue({ refused: 1 });
    expect((await post('/v1/otlp/traces', otlpTraces(2))).statusCode).toBe(200);
    expect(storageFailures()).toEqual([[1, { signal: 'traces', reason: 'refused' }]]);
  });

  describe('a hook that copies the records', () => {
    const refuseSecond = (records: any[]) => ({
      ingested: records.length - 1, failed: 1, durationMs: 1, unstored: [{ index: 1, refused: true }],
      rows: records.filter((_, i) => i !== 1).map((r, i) => ({ ...r, id: `00000000-0000-4000-8000-00000000000${i}` })),
    });
    const COPIES: Array<[string, (r: any) => any]> = [
      ['with a spread', (r) => ({ ...r })],
      ['through JSON', (r) => ({ ...JSON.parse(JSON.stringify(r)), time: r.time })],
    ];

    it.each(COPIES)('%s: a refused log is still reported at its position', async (_name, copy) => {
      hooks.register('beforeIngest', async (ctx) => { ctx.records = ctx.records.map(copy).reverse(); });
      answerOf('ingestReturning', refuseSecond);
      const res = await post('/api/v1/ingest', { logs: native(3) });
      expect(res.json()).toMatchObject({ received: 2, rejected: [{ index: 1, reason: 'storage_refused' }] });
      await vi.waitFor(() => expect(queued.filter((q) => q.queue === 'sigma-detection')).toHaveLength(1));
      expect(queued.find((q) => q.queue === 'sigma-detection')!.data.logs.map((l: any) => l.message)).toEqual(['m2 uid=user2', 'm0 uid=user0']);
    });

    it('a refused record the hook made is counted, without a position', async () => {
      hooks.register('beforeIngest', async (ctx) => {
        const [first] = ctx.records;
        ctx.records.splice(1, 0, { time: first.time, projectId: first.projectId, service: 'hook', level: 'info', message: 'made' });
      });
      answerOf('ingestReturning', refuseSecond);
      const res = await post('/api/v1/ingest', { logs: native(2) });
      expect(res.json()).toMatchObject({ received: 2, rejected: [{ reason: 'storage_refused' }] });
      expect(res.json().rejected[0]).not.toHaveProperty('index');
    });

    it('a copy next to its record is stored with an id of its own', async () => {
      hooks.register('beforeIngest', async (ctx) => { ctx.records.push({ ...ctx.records[0], message: 'copy' }); });
      expect((await post('/api/v1/ingest', { logs: native(1) })).json()).toMatchObject({ received: 2 });
      const stored = await rows('logs');
      expect(new Set(stored.map((l) => l.id)).size).toBe(2);
    });

    it('the bytes billed are those of what was sent, also for a key the pipeline writes too', async () => {
      const bytes = () => events.filter((e) => e.type === 'logs.ingested.bytes').map((e) => e.quantity);
      const time = new Date().toISOString();
      const body = { logs: [{ ...native(1)[0], time, message: 'uid=user7' }, { ...native(1)[0], time, metadata: { n: 'x'.repeat(500) } }] };
      await post('/api/v1/ingest', body);
      await pipelineService.create({ organizationId, projectId, name: 'p', steps: [{ type: 'grok', pattern: 'uid=user%{INT:n:int}' }] });
      hooks.register('beforeIngest', async (ctx) => { ctx.records = ctx.records.map((r) => ({ ...r })); });
      await post('/api/v1/ingest', body);
      expect(bytes()).toHaveLength(2);
      expect(bytes()[1]).toBe(bytes()[0]);
    });

    it('what a hook takes out of a log is in no job and no identifier', async () => {
      hooks.register('beforeIngest', async (ctx) => { for (const r of ctx.records) r.message = r.message.replace(/user0/, '***'); });
      await post('/api/v1/ingest', { logs: native(2) });
      await vi.waitFor(() => expect(queued.filter((q) => q.queue === 'exception-parsing')).toHaveLength(1));
      expect(JSON.stringify(queued)).not.toContain('user0');
      await vi.waitFor(async () => {
        const ids = await db.selectFrom('log_identifiers').select('identifier_value').where('project_id', '=', projectId).execute();
        expect(ids.map((i) => i.identifier_value)).toEqual(['user1']);
      });
    });
  });

  describe('receiver events', () => {
    const MINUTE = 60_000;
    let receiver: { id: string; token: string };
    const send = (payload: unknown) => app.inject({ method: 'POST', url: `/api/v1/receivers/${receiver.id}/${receiver.token}`, payload: payload as object });
    const event = async (payload: Record<string, unknown> = { msg: 'hello' }) => receiversService.recordEvent(receiver.id, payload);
    const read = async (id: string) => (await receiversService.getEventWithReceiver(id))!;
    const run = (eventId: string) => processReceiverEvent({ id: 'j', name: 'process', data: { eventId } });
    const later = (ms: number) => sweepReceiverEvents(Date.now() + ms);

    beforeEach(async () => {
      await db.deleteFrom('receiver_events').execute();
      receiver = await receiversService.createReceiver({ projectId, name: 'in', adapterType: 'generic' });
    });

    it('wait while the storage is not available, and go in once it is', async () => {
      const id = await event();
      const write = answerOf('ingestReturning', down);
      await run(id);
      expect(await read(id)).toMatchObject({ status: 'pending', error: expect.stringMatching(/^Attempt 1 at .*: the storage is not available/) });
      expect(await later(0)).toBe(1);
      expect(await read(id)).toMatchObject({ status: 'pending', error: expect.stringMatching(/^Attempt 2 /) });
      write.mockRestore();
      expect(await later(0)).toBe(1);
      expect(await read(id)).toMatchObject({ status: 'processed', error: null });
      expect(await rows('logs')).toHaveLength(1);
    });

    describe('many of them', () => {
      const statuses = async () => {
        const all = await db.selectFrom('receiver_events').select(['status', 'raw_payload']).execute();
        return all.reduce<Record<string, number>>((n, e) => ({ ...n, [e.status]: (n[e.status] ?? 0) + 1 }), {});
      };
      /** Events of `receivers` receivers, all of which found the storage down once. */
      async function outage(receivers: number, each: number) {
        const ids = [receiver.id];
        while (ids.length < receivers) ids.push((await receiversService.createReceiver({ projectId, name: `in${ids.length}`, adapterType: 'generic', fieldMapping: { message: 'msg' } })).id);
        await receiversService.updateReceiver(receiver.id, projectId, { fieldMapping: { message: 'msg' } });
        const note = `Attempt 3 at ${new Date().toISOString()}: the storage is not available, it is tried again later`;
        await db.insertInto('receiver_events').values(ids.flatMap((receiver_id, r) => Array.from({ length: each }, (_, i) => ({
          receiver_id, status: 'pending', raw_payload: { msg: `r${r}-${String(i).padStart(4, '0')}` }, error: note, received_at: new Date(Date.now() - 100_000 + i),
        })))).execute();
      }

      it('are drained in one sweep, in few writes, each receiver in order', async () => {
        await outage(3, 120);
        const write = vi.spyOn(reservoir, 'ingestReturning');
        expect(await later(0)).toBe(360);
        expect(await statuses()).toEqual({ processed: 300 });
        const order = write.mock.calls.flatMap(([records]) => records.map((r) => r.message));
        expect(write.mock.calls.length).toBeLessThanOrEqual(10);
        for (const r of ['r0', 'r1', 'r2']) {
          const own = order.filter((m) => m.startsWith(r));
          expect(own).toHaveLength(120);
          expect(own).toEqual([...own].sort());
        }
        expect(new Set((await rows('logs')).map((l) => l.message)).size).toBe(360);
      });

      it('while the storage is still down one probe and a few writes are made', async () => {
        await outage(6, 5);
        const write = answerOf('ingestReturning', down);
        await later(5 * MINUTE);
        expect(write.mock.calls.length).toBeLessThan(35);
        expect(await statuses()).toEqual({ pending: 30 });
      });

      it('one that breaks the write of all is left behind alone', async () => {
        await outage(1, 20);
        const real = reservoir.ingestReturning.bind(reservoir);
        vi.spyOn(reservoir, 'ingestReturning').mockImplementation((async (records: any[]) =>
          records.some((r) => r.message === 'r0-0000') ? down(records) : real(records)) as never);
        await later(20 * MINUTE);
        expect(await statuses()).toEqual({ pending: 1, processed: 19 });
        expect(await rows('logs')).toHaveLength(19);
      });

      it('one a hook refuses fails alone, and one whose logs a hook drops is no success', async () => {
        await outage(1, 6);
        hooks.register('beforeIngest', async (ctx) => {
          if (ctx.records.some((r) => r.message === 'r0-0002')) throw new HookRejectionError('policy.test', 'blocked', 403);
          ctx.records = ctx.records.filter((r) => r.message !== 'r0-0004');
        });
        await later(0);
        expect(await statuses()).toEqual({ failed: 2, processed: 4 });
        expect((await rows('logs')).map((l) => l.message).sort()).toEqual(['r0-0000', 'r0-0001', 'r0-0003', 'r0-0005']);
      });

      it('a write that went through without an answer is not made twice', async () => {
        await outage(1, 10);
        const real = reservoir.ingestReturning.bind(reservoir);
        vi.spyOn(reservoir, 'ingestReturning')
          .mockImplementationOnce(real as never)
          .mockImplementationOnce((async (records: any[]) => { await real(records); return down(records); }) as never);
        await later(0);
        expect(await statuses()).toEqual({ processed: 10 });
        expect(await rows('logs')).toHaveLength(10);
      });
    });

    it('are taken up when the job never ran: the database was down, or the queue lost it', async () => {
      const id = await event();
      vi.spyOn(receiversService, 'getEventWithReceiver').mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
      await expect(run(id)).rejects.toThrow('ECONNREFUSED');
      expect((await read(id)).status).toBe('pending');
      expect(await later(0)).toBe(0);
      expect(await later(MINUTE)).toBe(1);
      expect((await read(id)).status).toBe('processed');
    });

    it('stored, then the result cannot be written: not stored twice', async () => {
      const id = await event();
      vi.spyOn(receiversService, 'completeEvent').mockRejectedValueOnce(new Error('connection lost'));
      await expect(run(id)).rejects.toThrow('connection lost');
      expect(await read(id)).toMatchObject({ status: 'pending', error: expect.stringMatching(/in progress$/) });
      expect(await later(MINUTE)).toBe(0);
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * MINUTE);
      expect(await sweepReceiverEvents()).toBe(1);
      expect(await read(id)).toMatchObject({ status: 'processed' });
      expect(await rows('logs')).toHaveLength(1);
    });

    it('are worked on by one process at a time', async () => {
      const id = await event();
      await Promise.all([run(id), run(id), later(MINUTE)]);
      expect(await rows('logs')).toHaveLength(1);
    });

    it('fail after three days, with the payload kept', async () => {
      const id = await event();
      await db.updateTable('receiver_events').set({ received_at: new Date(Date.now() - 73 * 60 * MINUTE) }).where('id', '=', id).execute();
      answerOf('ingestReturning', down);
      await later(0);
      expect(await read(id)).toMatchObject({ status: 'failed', error: 'the storage was not available for 3 days', rawPayload: { msg: 'hello' } });
    });

    it('that wait are never pruned', async () => {
      const waiting = await event();
      for (let i = 0; i < 4; i++) await receiversService.completeEvent(await event({ i }), { status: 'processed' });
      await receiversService.pruneEvents(receiver.id, 2);
      const left = await receiversService.listEvents(receiver.id);
      expect(left).toHaveLength(3);
      expect(left.map((e) => e.id)).toContain(waiting);
    });

    it('past the limit of waiting ones the endpoint refuses, with a reason', async () => {
      await db.insertInto('receiver_events')
        .values(Array.from({ length: ReceiversService.MAX_PENDING_PER_RECEIVER }, () => ({ receiver_id: receiver.id, status: 'pending', raw_payload: {} })))
        .execute();
      const res = await send({ msg: 'one more' });
      expect(res.statusCode).toBe(429);
      expect(res.headers['retry-after']).toBe('60');
      expect(res.json().error).toMatch(/waiting to be processed/);
    });

    it('the endpoint: clean payload, 400 when nested too deep, 503 when the database is down', async () => {
      const res = await send({ msg: 'cut \ud83d', 'n\0': 1 });
      expect(res.statusCode).toBe(202);
      expect((await read(res.json().eventId)).rawPayload).toEqual({ msg: 'cut \ufffd', n: 1 });
      expect((await send(deep(101))).statusCode).toBe(400);
      vi.spyOn(receiversService, 'recordEvent').mockRejectedValue(new Error('connect ECONNREFUSED'));
      const down = await send({ msg: 'x' });
      expect(down.statusCode).toBe(503);
      expect(down.headers['retry-after']).toBe('5');
    });
  });
});
