// Rows that a real database cannot take, or has already, among others that it
// can. Runs on every engine where they are required (RESERVOIR_CONFORMANCE_REQUIRED=1,
// as in CI), otherwise on those in RESERVOIR_CONFORMANCE_ENGINES; RESERVOIR_*_URL
// says where they are. Own database or schema: the conformance suites drop theirs.

import { randomUUID } from 'node:crypto';
import { createClient } from '@clickhouse/client';
import { MongoClient } from 'mongodb';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isConformanceRequired, probeConformanceTarget, resolveConformanceTarget } from '../conformance/index.js';
import { parseConformanceEngines } from '../conformance/targets.js';
import { isWriteFailed } from '../core/ingest-outcome.js';
import type { LogRecord, SpanRecord, StorageConfig, TraceRecord } from '../core/types.js';
import { ClickHouseEngine } from './clickhouse/clickhouse-engine.js';
import { MongoDBEngine } from './mongodb/mongodb-engine.js';
import { TimescaleEngine } from './timescale/timescale-engine.js';

const engines = isConformanceRequired() ? ['timescale', 'clickhouse', 'mongodb'] : parseConformanceEngines();
const DAY = 86_400_000;
const SCHEMA = 'reservoir_ts_write_failures';
const ORG = randomUUID();

const nested = (levels: number) => JSON.parse('{"a":'.repeat(levels) + '1' + '}'.repeat(levels));
const log = (projectId: string, message: string, over: Partial<LogRecord> = {}): LogRecord => ({
  time: new Date(), projectId, service: 'api', level: 'info', message, ...over,
});
const span = (projectId: string, spanId: string, over: Partial<SpanRecord> = {}): SpanRecord => {
  const time = over.time ?? new Date();
  return { time, startTime: time, endTime: time, durationMs: 0, spanId, traceId: 't1', projectId, organizationId: ORG, serviceName: 'api', operationName: 'op', ...over };
};
const summary = (projectId: string, over: Partial<TraceRecord> = {}): TraceRecord => ({
  traceId: 't1', projectId, organizationId: ORG, serviceName: 'api', startTime: new Date(), endTime: new Date(), durationMs: 0, spanCount: 1, error: false, ...over,
});

async function configOf(name: 'timescale' | 'clickhouse' | 'mongodb'): Promise<StorageConfig> {
  const target = resolveConformanceTarget(name);
  await probeConformanceTarget(target);
  return name === 'timescale' ? { ...target.config, schema: SCHEMA } : { ...target.config, database: `${target.config.database}_writes` };
}

const messages = async (engine: ClickHouseEngine | MongoDBEngine | TimescaleEngine, projectId: string) => {
  const { logs } = await engine.query({ projectId, from: new Date(Date.now() - 400 * DAY), to: new Date(Date.now() + DAY), limit: 1000 });
  return logs.map((l) => l.message).sort();
};

describe.skipIf(!engines.includes('timescale'))('TimescaleDB', () => {
  let engine: TimescaleEngine;
  let pool: pg.Pool;
  const query = vi.fn();

  beforeAll(async () => {
    const config = await configOf('timescale');
    pool = new pg.Pool({
      host: config.host, port: config.port, database: config.database, user: config.username, password: config.password, max: 3,
      options: '-c timescaledb.max_tuples_decompressed_per_dml_transaction=100',
    });
    await pool.query('CREATE EXTENSION IF NOT EXISTS timescaledb');
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    engine = new TimescaleEngine(config, { pool });
    await engine.initialize();
    const real = pool.query.bind(pool);
    query.mockImplementation((...args: any[]) => (real as any)(...args));
    (pool as any).query = query;
  }, 120_000);
  afterAll(async () => pool?.end());

  it('spans sent again count as stored, once, and those of another project are refused', async () => {
    const [p, other] = [randomUUID(), randomUUID()];
    const time = new Date();
    const batch = [span(p, 'a', { time }), span(p, 'b', { time })];
    expect(await engine.ingestSpans(batch)).toMatchObject({ ingested: 2, failed: 0 });
    expect(await engine.ingestSpans(batch)).toMatchObject({ ingested: 2, failed: 0, repeated: [0, 1] });
    expect(await engine.ingestSpans([...batch, span(p, 'c', { time })])).toMatchObject({ ingested: 3, repeated: [0, 1] });
    expect(await engine.ingestSpans([span(other, 'a', { time }), span(other, 'd', { time })])).toMatchObject({
      ingested: 1, unstored: [{ index: 0, refused: true, reason: 'id_taken' }],
    });
    expect((await engine.getSpansByTraceId('t1', p)).map((s) => s.spanId).sort()).toEqual(['a', 'b', 'c']);
    expect((await engine.getSpansByTraceId('t1', other)).map((s) => s.spanId)).toEqual(['d']);
  });

  it('the same batch sent by two requests at once', async () => {
    const p = randomUUID();
    const time = new Date();
    const batch = Array.from({ length: 500 }, (_, i) => span(p, `s${i}`, { time }));
    const results = await Promise.all([engine.ingestSpans(batch), engine.ingestSpans(batch)]);
    expect(results.map((r) => [r.ingested, r.failed])).toEqual([[500, 0], [500, 0]]);
    expect(await engine.getSpansByTraceId('t1', p)).toHaveLength(500);
  });

  it('a summary that was missing is completed, one that was there is not counted twice', async () => {
    const p = randomUUID();
    await engine.ingestSpans([span(p, 'a'), span(p, 'b'), span(p, 'c')]);
    await engine.upsertTraces([summary(p, { spanCount: 2, recount: true })]);
    expect((await engine.getTraceById('t1', p))?.spanCount).toBe(3);
    await engine.upsertTraces([summary(p, { spanCount: 2, recount: true })]);
    expect((await engine.getTraceById('t1', p))?.spanCount).toBe(3);
    await engine.upsertTraces([summary(p, { spanCount: 2 })]);
    expect((await engine.getTraceById('t1', p))?.spanCount).toBe(5);
  });

  it('batches of one trace that come at once: no summary is lost, and a resent batch settles the count', async () => {
    const p = randomUUID();
    const first = Array.from({ length: 5 }, (_, i) => span(p, `r${i}`));
    await engine.ingestSpans(first);
    await engine.upsertTraces([summary(p, { spanCount: 5 })]);
    for (let round = 0; round < 10; round++) {
      const batches = Array.from({ length: 4 }, (_, b) => Array.from({ length: 3 }, (_, i) => span(p, `${round}-${b}-${i}`)));
      await engine.ingestSpans(batches.flat());
      await Promise.all([
        ...batches.map((batch) => engine.upsertTraces([summary(p, { spanCount: batch.length })])),
        engine.upsertTraces([summary(p, { spanCount: 5, recount: true })]),
      ]);
      // Never below what is there: a count that is too low would stay.
      expect((await engine.getTraceById('t1', p))!.spanCount).toBeGreaterThanOrEqual(5 + (round + 1) * 12);
      await engine.upsertTraces([summary(p, { spanCount: 5, recount: true })]);
      expect((await engine.getTraceById('t1', p))!.spanCount).toBe(5 + (round + 1) * 12);
    }
  }, 30_000);

  it('a trace and a span longer than 24.8 days', async () => {
    const p = randomUUID();
    const now = Date.now();
    const long = { startTime: new Date(now - 30 * DAY), endTime: new Date(now), durationMs: 30 * DAY };
    expect(await engine.ingestSpans([span(p, 'long', long)])).toMatchObject({ ingested: 1, failed: 0 });
    expect(await engine.upsertTraces([summary(p, long)])).toEqual({ refused: 0 });
    // Both sides of the conflict: the stored one is widened past the limit too.
    await engine.upsertTraces([summary(p, { startTime: new Date(now), endTime: new Date(now + 1000) })]);
    const trace = await engine.getTraceById('t1', p);
    expect(trace).toMatchObject({ durationMs: 2_147_483_647, spanCount: 2 });
    expect(trace!.endTime.getTime() - trace!.startTime.getTime()).toBe(30 * DAY + 1000);
  });

  it('logs with what jsonb and text do not take are stored, clean', async () => {
    const p = randomUUID();
    const result = await engine.ingestReturning([log(p, 'cut \ud83d'), log(p, 'n\0ul', { metadata: { 'k\0': ['\udc00', '😀'] } })]);
    expect(result).toMatchObject({ ingested: 2, failed: 0 });
    expect(result.rows.map((r) => [r.message, r.metadata])).toEqual([['cut \ufffd', null], ['nul', { k: ['\ufffd', '😀'] }]]);
  });

  it('80 rows known to be bad among 8,192 cost one more insert', async () => {
    const p = randomUUID();
    const batch = Array.from({ length: 8192 }, (_, i) => span(p, `s${i}`, i % 102 === 0 && i < 8160 ? { attributes: nested(20_000) } : {}));
    query.mockClear();
    const result = await engine.ingestSpans(batch);
    expect(result).toMatchObject({ ingested: 8112, failed: 80 });
    expect(query.mock.calls.filter(([sql]) => /INSERT INTO/.test(String(sql))).length).toBeLessThanOrEqual(2);
  }, 60_000);

  it('rows only the database can refuse: those are found, and nobody else is lost', async () => {
    const p = randomUUID();
    // An index entry over 2,704 bytes that does not compress.
    const name = () => Array.from({ length: 200 }, () => randomUUID()).join('');
    const batch = Array.from({ length: 1000 }, (_, i) => span(p, `s${i}`, i % 100 === 7 ? { operationName: name() } : {}));
    const result = await engine.ingestSpans(batch);
    expect(result).toMatchObject({ ingested: 990, failed: 10 });
    expect(result.unstored).toEqual(Array.from({ length: 10 }, (_, i) => ({ index: i * 100 + 7, refused: true })));
    expect(await engine.getSpansByTraceId('t1', p)).toHaveLength(990);
  }, 60_000);

  it('late spans for a compressed chunk go in past the decompression limit, and again', async () => {
    const p = randomUUID();
    const base = Date.now() - 60 * DAY;
    const at = (i: number) => new Date(base + i * 1000);
    await engine.ingestSpans(Array.from({ length: 2000 }, (_, i) => span(p, `old${i}`, { time: at(i) })));
    await pool.query(`ALTER TABLE ${SCHEMA}.spans SET (timescaledb.compress, timescaledb.compress_segmentby = 'project_id, trace_id', timescaledb.compress_orderby = 'time DESC')`);
    await pool.query(`SELECT compress_chunk(c, if_not_compressed => TRUE) FROM show_chunks('${SCHEMA}.spans', older_than => INTERVAL '30 days') c`);
    const late = Array.from({ length: 500 }, (_, i) => span(p, i % 2 ? `old${i * 3}` : `late${i}`, { time: at(i * 3) }));
    const result = await engine.ingestSpans(late);
    expect(isWriteFailed(result)).toBe(false);
    expect(result).toMatchObject({ ingested: 500, failed: 0 });
    expect(result.repeated).toHaveLength(250);
    expect((await engine.getSpansByTraceId('t1', p)).length).toBe(2250);
  }, 60_000);
});

describe.skipIf(!engines.includes('clickhouse'))('ClickHouse', () => {
  let config: StorageConfig;
  let engine: ClickHouseEngine;
  let admin: ReturnType<typeof createClient>;

  beforeAll(async () => {
    config = await configOf('clickhouse');
    engine = new ClickHouseEngine(config, { insertFlushMs: 50, traceSummaryFlushMs: 0 });
    await engine.connect();
    await engine.initialize();
    admin = createClient({ url: `http://${config.host}:${config.port}`, username: config.username, password: config.password, database: config.database });
  }, 120_000);
  afterAll(async () => {
    await engine?.disconnect();
    await admin?.close();
  });

  const twenty = (p: string) => Array.from({ length: 20 }, (_, i) => log(p, `m${i}`, i === 7 ? { id: 'not a uuid' } : {}));

  it('a refused row is left out and the others are stored once', async () => {
    const p = randomUUID();
    expect(await engine.ingestReturning(twenty(p))).toMatchObject({ ingested: 19, failed: 1, unstored: [{ index: 7, refused: true }] });
    expect(await messages(engine, p)).toEqual(twenty(p).filter((_, i) => i !== 7).map((l) => l.message).sort());
  });

  it('the same for a user that may only read and write, who cannot insert into null()', async () => {
    await admin.command({ query: 'DROP USER IF EXISTS lt_writer' });
    await admin.command({ query: "CREATE USER lt_writer IDENTIFIED WITH plaintext_password BY 'lt_writer'" });
    await admin.command({ query: `GRANT SELECT, INSERT ON ${config.database}.* TO lt_writer` });
    const writer = new ClickHouseEngine({ ...config, username: 'lt_writer', password: 'lt_writer' }, { skipInitialize: true, insertFlushMs: 50 });
    await writer.connect();
    try {
      const plain = createClient({ url: `http://${config.host}:${config.port}`, username: 'lt_writer', password: 'lt_writer', database: config.database });
      await expect(plain.insert({ table: "FUNCTION null('a String')", values: [{ a: 'x' }], format: 'JSONEachRow' })).rejects.toMatchObject({ code: '497' });
      await plain.close();
      const p = randomUUID();
      expect(await writer.ingest(twenty(p))).toMatchObject({ ingested: 19, unstored: [{ index: 7, refused: true }] });
      expect(await messages(engine, p)).toHaveLength(19);
    } finally {
      await writer.disconnect();
      await admin.command({ query: 'DROP USER IF EXISTS lt_writer' });
    }
  });

  it('half an emoji is replaced and the row stored', async () => {
    const p = randomUUID();
    expect(await engine.ingest([log(p, 'a'), log(p, 'cut \ud83d')])).toMatchObject({ ingested: 2, failed: 0 });
    expect(await messages(engine, p)).toEqual(['a', 'cut \ufffd']);
  });

  it('logs of 150 different days in one batch', async () => {
    const p = randomUUID();
    const logs = Array.from({ length: 150 }, (_, i) => log(p, `d${i}`, { time: new Date(Date.now() - i * DAY) }));
    expect(await engine.ingest(logs)).toMatchObject({ ingested: 150, failed: 0 });
    expect(await messages(engine, p)).toHaveLength(150);
  });

  it('a span longer than a UInt32 of milliseconds does not wrap around', async () => {
    const p = randomUUID();
    const now = Date.now();
    await engine.ingestSpans([span(p, 'long', { startTime: new Date(now - 60 * DAY), endTime: new Date(now), durationMs: 60 * DAY })]);
    // Stored as the most the column holds, read from start and end.
    expect((await engine.getSpansByTraceId('t1', p))[0].durationMs).toBe(60 * DAY);
    expect(await engine.upsertTraces([summary(p, { startTime: new Date(now - 60 * DAY), endTime: new Date(now), durationMs: 60 * DAY })])).toEqual({ refused: 0 });
    const trace = await engine.getTraceById('t1', p);
    expect(trace!.endTime.getTime() - trace!.startTime.getTime()).toBe(60 * DAY);
  });
});

describe.skipIf(!engines.includes('mongodb'))('MongoDB', () => {
  let engine: MongoDBEngine;

  beforeAll(async () => {
    engine = new MongoDBEngine(await configOf('mongodb'));
    await engine.connect();
    await engine.initialize();
  }, 120_000);
  afterAll(async () => engine?.disconnect());

  it.each([
    ['101 levels, which it can take, next to one', 101, 2],
    ['185 levels, over the limit of a document', 185, 1],
    ['210 levels, over the limit of the whole message', 210, 1],
    ['5,000 levels, over what the driver can encode', 5_000, 1],
  ])('metadata nested %s', async (_name, levels, stored) => {
    const p = randomUUID();
    const batch = [log(p, 'good'), log(p, 'deep', { metadata: nested(levels) })];
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await engine.ingestReturning(batch);
      expect(isWriteFailed(result)).toBe(false);
      expect(result).toMatchObject({ ingested: stored, failed: 2 - stored });
      if (stored === 1) expect(result.unstored).toEqual([{ index: 1, refused: true }]);
    }
  });

  it.each([['a message of 16 MB', { message: ' w'.padEnd(16_000_000, 'word ') }], ['metadata nested 185 levels', { metadata: nested(185) }]])(
    '%s costs only itself, not the logs after it in the bucket',
    async (_name, bad) => {
      const p = randomUUID();
      const batch = Array.from({ length: 20 }, (_, i) => log(p, `m${i}`, i === 7 ? bad : {}));
      expect(await engine.ingestReturning(batch)).toMatchObject({ ingested: 19, unstored: [{ index: 7, refused: true }] });
      expect(await messages(engine, p)).toEqual(batch.filter((_, i) => i !== 7).map((l) => l.message).sort());
    },
    60_000,
  );

  it('asks for the journal on every write it confirms, and leaves w to the server', async () => {
    const { host, port, database } = await configOf('mongodb');
    const client = new MongoClient(`mongodb://${host}:${port}/${database}`, { monitorCommands: true });
    const sent: Record<string, unknown[]> = {};
    client.on('commandStarted', ({ commandName, command }) => {
      if (commandName === 'insert' || commandName === 'update') (sent[command[commandName]] ??= []).push(command.writeConcern);
    });
    await client.connect();
    const own = new MongoDBEngine(await configOf('mongodb'), { client });
    try {
      await own.initialize();
      for (const name of Object.keys(sent)) delete sent[name];
      const p = randomUUID();
      await own.ingest([log(p, 'a')]);
      await own.ingestReturning([log(p, 'b')]);
      await own.ingestSpans([span(p, 's1')]);
      await own.ingestMetrics([{ time: new Date(), projectId: p, organizationId: ORG, metricName: 'm', metricType: 'gauge', value: 1, serviceName: 's', exemplars: [{ exemplarValue: 1 }] }]);
      await own.upsertTraces([summary(p)]);
      const { logs, spans, metrics, metric_exemplars: exemplars, traces } = sent;
      expect({ logs, spans, metrics, exemplars, traces }).toEqual({
        logs: [{ j: true }, { j: true }], spans: [{ j: true }], metrics: [{ j: true }], exemplars: [{ j: true }], traces: [{ j: true }],
      });
    } finally {
      await client.close();
    }
  });

  it('a NUL in a key is removed and the log stored', async () => {
    const p = randomUUID();
    const result = await engine.ingestReturning([log(p, 'a'), log(p, 'nul', { metadata: { 'a\0b': 1 } })]);
    expect(result).toMatchObject({ ingested: 2, failed: 0 });
    expect(await messages(engine, p)).toEqual(['a', 'nul']);
  });

  it('a trace longer than 24.8 days', async () => {
    const p = randomUUID();
    const now = Date.now();
    expect(await engine.upsertTraces([summary(p, { startTime: new Date(now - 60 * DAY), endTime: new Date(now), durationMs: 60 * DAY })])).toEqual({ refused: 0 });
    expect((await engine.getTraceById('t1', p))?.durationMs).toBe(60 * DAY);
  });
});
