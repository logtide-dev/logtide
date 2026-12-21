// What each engine makes of an insert that fails: a row nobody can store, or
// the service. Fake clients, so that every step a real failure can hit is reached.

import { BSON, MongoBulkWriteError, MongoInvalidArgumentError } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { isWriteFailed } from '../core/ingest-outcome.js';
import type { LogRecord, MetricRecord, SpanRecord } from '../core/types.js';
import { ClickHouseEngine } from './clickhouse/clickhouse-engine.js';
import { MongoDBEngine } from './mongodb/mongodb-engine.js';
import { TimescaleEngine } from './timescale/timescale-engine.js';

const CONFIG = { host: 'x', port: 1, database: 'x', username: 'x', password: 'x' };
const coded = (code: string, message = 'secret text of the row') => Object.assign(new Error(message), { code });

const log = (message: string): LogRecord => ({ time: new Date(), projectId: 'p', service: 'api', level: 'info', message });
const logs = (...messages: string[]) => messages.map(log);
const span = (operationName: string): SpanRecord => ({
  time: new Date(), startTime: new Date(), endTime: new Date(), durationMs: 1, spanId: 's', traceId: 't',
  projectId: 'p', organizationId: 'o', serviceName: 'api', operationName,
});
const metric = (metricName: string, exemplars: number[] = []): MetricRecord => ({
  time: new Date(), projectId: 'p', organizationId: 'o', metricName, metricType: 'gauge', value: 1, serviceName: 'api',
  exemplars: exemplars.map((exemplarValue) => ({ exemplarValue })),
});

describe('TimescaleDB', () => {
  /** A table that takes any message but the ones in `bad`, with transactions and savepoints. */
  function setup(bad: string[], fail: (sql: string, nth: number) => Error | null = () => null) {
    let committed: string[] = [];
    const statements: string[] = [];
    let id = 0;
    const session = () => {
      let open: string[] | null = null;
      let saved: string[] = [];
      let inserts = 0;
      return async (text: string, values: any[] = []) => {
        const sql = text.replace(/^\/\*.*?\*\/\s*/, '').trim();
        statements.push(sql.split(/\s+/).slice(0, 3).join(' '));
        if (sql === 'BEGIN') open = [...committed];
        else if (sql === 'COMMIT') { committed = open!; open = null; }
        else if (sql === 'ROLLBACK') open = null;
        else if (sql.startsWith('SAVEPOINT')) saved = [...open!];
        else if (sql.startsWith('ROLLBACK TO')) open = [...saved];
        else if (sql.includes('INSERT INTO')) {
          const err = fail(sql, ++inserts);
          if (err) throw err;
          const names = /\.logs \(id/.test(sql) ? values[5]
            : /\.logs /.test(sql) ? values[4]
            : /\.spans \(/.test(sql) ? values[7]
            : /\.metrics \(/.test(sql) ? values[3]
            : (values[4] as number[]).map((v) => `exemplar ${v}`);
          if (names.some((n: string) => bad.includes(n))) throw coded('22P02');
          if (open) open.push(...names); else committed.push(...names);
          return { rows: names.map((message: string) => ({ id: `id${++id}`, time: new Date(), message, metadata: null })) };
        }
        return { rows: [] };
      };
    };
    const pool = {
      query: session(),
      connect: async () => ({ query: session(), release: vi.fn(), on: vi.fn(), off: vi.fn() }),
    };
    const engine = new TimescaleEngine(CONFIG, { pool: pool as never, skipInitialize: true });
    return { engine, statements, stored: () => committed };
  }

  it('stores the good rows once, in order, and lists the refused ones', async () => {
    const { engine, stored } = setup(['bad1', 'bad2']);
    await engine.connect();
    const result = await engine.ingestReturning(logs('a', 'bad1', 'b', 'c', 'bad2'));
    expect(result).toMatchObject({ ingested: 3, failed: 2, unstored: [{ index: 1, refused: true }, { index: 4, refused: true }] });
    expect(result.rows.map((r) => r.message)).toEqual(['a', 'b', 'c']);
    expect(stored()).toEqual(['a', 'b', 'c']);
    expect(isWriteFailed(result)).toBe(false);
  });

  it('a good batch is one statement', async () => {
    const { engine, statements } = setup([]);
    await engine.connect();
    await engine.ingest(logs('a', 'b'));
    expect(statements).toEqual(['INSERT INTO public.logs']);
  });

  it.each([
    ['57P01', 'the server is stopping'],
    ['53100', 'disk full'],
    ['40P01', 'deadlock'],
    ['23503', 'the project is not there'],
    ['22012', 'a data error that is not known to be about a row'],
  ])('%s (%s) is the service: nothing is tried again', async (code) => {
    const { engine, statements, stored } = setup([], () => coded(code));
    await engine.connect();
    for (const result of [await engine.ingest(logs('a', 'b')), await engine.ingestReturning(logs('a', 'b')), await engine.ingestMetrics([metric('m')])]) {
      expect(isWriteFailed(result)).toBe(true);
      expect(result).toMatchObject({ ingested: 0, errors: [{ code }] });
    }
    expect(statements.filter((s) => s.startsWith('INSERT'))).toHaveLength(3);
    expect(stored()).toEqual([]);
  });

  it('keeps nothing when the service fails while the refused rows are looked for', async () => {
    // Second insert of the transaction: the first half is already accepted.
    const { engine, stored } = setup(['bad'], (_sql, nth) => (nth === 2 ? new Error('Connection terminated unexpectedly') : null));
    await engine.connect();
    const result = await engine.ingestReturning(logs('a', 'b', 'c', 'bad'));
    expect(isWriteFailed(result)).toBe(true);
    expect(result.rows).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it('spans: leaves out the refused one', async () => {
    const { engine, stored } = setup(['bad']);
    await engine.connect();
    expect(await engine.ingestSpans([span('a'), span('bad'), span('b')])).toMatchObject({
      ingested: 2, failed: 1, unstored: [{ index: 1, refused: true }],
    });
    expect(stored()).toEqual(['a', 'b']);
  });

  it('metrics: a point and its exemplars are stored together or not at all', async () => {
    const { engine, stored } = setup(['exemplar 7']);
    await engine.connect();
    expect(await engine.ingestMetrics([metric('a', [1]), metric('b', [7])])).toMatchObject({ ingested: 1, unstored: [{ index: 1, refused: true }] });
    expect(stored()).toEqual(['a', 'exemplar 1']);

    const down = setup([], (sql) => (sql.includes('metric_exemplars') ? new Error('connection lost') : null));
    await down.engine.connect();
    expect(isWriteFailed(await down.engine.ingestMetrics([metric('a', [1])]))).toBe(true);
    expect(down.stored()).toEqual([]);
  });
});

describe('ClickHouse', () => {
  function setup(bad: string[], opts: { insert?: (table: string, nth: number) => Error | null; columns?: () => unknown[] } = {}) {
    const stored: Record<string, string[]> = {};
    const inserts: string[] = [];
    const nameOf = (row: any) => String(row.message ?? row.operation_name ?? row.metric_name ?? row.exemplar_value);
    const client = {
      insert: vi.fn(async ({ table, values }: any) => {
        inserts.push(table);
        const err = opts.insert?.(table, inserts.length);
        if (err) throw err;
        if (values.some((row: any) => bad.includes(nameOf(row)))) throw coded('25');
        if (!table.startsWith('FUNCTION')) (stored[table] ??= []).push(...values.map(nameOf));
      }),
      query: vi.fn(async () => ({
        json: async () => (opts.columns ?? (() => [{ name: 'message', type: 'String' }, { name: 'level', type: "Enum8('a\\'b' = 1)" }]))(),
      })),
      close: vi.fn(),
    };
    const engine = new ClickHouseEngine(CONFIG, { client: client as never, skipInitialize: true });
    return { engine, inserts, stored };
  }
  const real = (inserts: string[]) => inserts.filter((t) => !t.startsWith('FUNCTION'));

  it('finds the refused rows without storing anything, then inserts the rest once', async () => {
    const { engine, inserts, stored } = setup(['bad']);
    const result = await engine.ingestReturning(logs('a', 'b', 'bad', 'c'));
    expect(result).toMatchObject({ ingested: 3, failed: 1, unstored: [{ index: 2, refused: true }] });
    expect(result.rows.map((r) => r.message)).toEqual(['a', 'b', 'c']);
    expect(stored).toEqual({ logs: ['a', 'b', 'c'] });
    expect(real(inserts)).toEqual(['logs', 'logs']);
    expect(inserts[1]).toBe("FUNCTION null('`message` String, `level` Enum8(\\'a\\\\\\'b\\' = 1)')");
  });

  it('a batch of refused rows only is not inserted again', async () => {
    const { engine, inserts } = setup(['bad']);
    expect(await engine.ingest(logs('bad'))).toMatchObject({ ingested: 0, failed: 1, unstored: [{ index: 0, refused: true }] });
    expect(real(inserts)).toEqual(['logs']);
  });

  it.each([
    ['the server is too busy', { insert: () => coded('252') }, 1],
    ['the connection is lost', { insert: () => new Error('socket hang up') }, 1],
    ['the rows are fine and the error is about something else', { insert: (t: string) => (t === 'logs' ? coded('27') : null) }, 1],
    ['the columns cannot be read', { insert: () => coded('27'), columns: () => { throw new Error('down'); } }, 1],
    ['the rows cannot be checked', { insert: (t: string) => coded(t === 'logs' ? '27' : '497') }, 1],
    ['the service fails on the rest', { insert: (t: string, nth: number) => (t === 'logs' && nth > 1 ? coded('241') : null) }, 2],
  ])('is a failed write when %s', async (name, opts, writes) => {
    const { engine, inserts, stored } = setup(['bad'], opts);
    const result = await engine.ingest(logs('a', name.startsWith('the rows are fine') ? 'b' : 'bad'));
    expect(isWriteFailed(result)).toBe(true);
    expect(result).toMatchObject({ ingested: 0, failed: 2 });
    expect(real(inserts)).toHaveLength(writes);
    expect(stored).toEqual({});
  });

  it('spans: leaves out the refused one', async () => {
    const { engine, stored } = setup(['bad']);
    expect(await engine.ingestSpans([span('bad'), span('a')])).toMatchObject({ ingested: 1, unstored: [{ index: 0, refused: true }] });
    expect(stored).toEqual({ spans: ['a'] });
  });

  it('metrics: no point is stored when the exemplars fail', async () => {
    const down = setup([], { insert: (t) => (t === 'metric_exemplars' ? coded('241') : null) });
    expect(isWriteFailed(await down.engine.ingestMetrics([metric('a', [1])]))).toBe(true);
    expect(down.stored).toEqual({});

    const { engine, stored } = setup(['7', 'bad']);
    expect(await engine.ingestMetrics([metric('bad'), metric('a', [1]), metric('b', [7]), metric('c')])).toMatchObject({
      ingested: 2, unstored: [{ index: 0, refused: true }, { index: 2, refused: true }],
    });
    expect(stored.metrics).toEqual(['a', 'c']);
  });
});

describe('MongoDB', () => {
  function setup(insertMany: (name: string, docs: any[]) => void) {
    const stored: Record<string, unknown[]> = {};
    const collection = (name: string) => ({
      insertMany: async (docs: any[]) => {
        insertMany(name, docs);
        (stored[name] ??= []).push(...docs);
        return { insertedCount: docs.length };
      },
    });
    const engine = new MongoDBEngine(CONFIG, { client: {} as never, skipInitialize: true });
    const inner = engine as any;
    inner.getDb = () => ({ collection });
    inner.logsCol = () => collection('logs');
    inner.spansCol = () => collection('spans');
    inner.beforeVolumeInsert = async () => null;
    inner.afterVolumeInsert = async () => undefined;
    const spanTotals = { beforeInsert: vi.fn(async () => 'token'), landed: vi.fn(), uncertain: vi.fn() };
    Object.defineProperty(inner, 'usesTotals', { value: true });
    inner.spanTotals = () => spanTotals;
    return { engine, stored, spanTotals };
  }
  const bulk = (inserted: number, errors: Array<{ index: number; code: number }>) => {
    const err = new MongoBulkWriteError({ message: 'secret', code: 1 } as never, { insertedCount: inserted } as never);
    err.writeErrors = errors as never;
    return err;
  };

  it('returns the rows that landed when some are not written', async () => {
    const { engine } = setup(() => { throw bulk(2, [{ index: 2, code: 6 }, { index: 0, code: 121 }]); });
    const result = await engine.ingestReturning(logs('a', 'b', 'c', 'd'));
    expect(result).toMatchObject({ ingested: 2, failed: 2, unstored: [{ index: 0, refused: true }, { index: 2, refused: false }] });
    expect(result.rows.map((r) => r.message)).toEqual(['b', 'd']);
    expect(isWriteFailed(result)).toBe(false);
  });

  it('a lost connection confirms nothing, even wrapped in a bulk error', async () => {
    const { engine, spanTotals } = setup(() => { throw bulk(0, []); });
    const result = await engine.ingestReturning(logs('a', 'b'));
    expect(result).toMatchObject({ ingested: 0, failed: 2, rows: [] });
    expect(isWriteFailed(result)).toBe(true);
    expect(isWriteFailed(await engine.ingestSpans([span('a')]))).toBe(true);
    expect(spanTotals.uncertain).toHaveBeenCalledWith('token');
    expect(spanTotals.landed).not.toHaveBeenCalled();
  });

  it('spans that landed are not reported as failed when the note about them fails', async () => {
    const { engine, spanTotals } = setup(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    spanTotals.landed.mockRejectedValue(new Error('connection lost'));
    expect(await engine.ingestSpans([span('a')])).toMatchObject({ ingested: 1, failed: 0 });
    vi.restoreAllMocks();
  });

  it('some written and no word on the others is a failed write', async () => {
    const { engine } = setup(() => { throw bulk(1, []); });
    expect(isWriteFailed(await engine.ingest(logs('a', 'b')))).toBe(true);
  });

  it('every row written, a write concern error on top: stored', async () => {
    const { engine } = setup(() => { throw bulk(2, []); });
    expect(await engine.ingest(logs('a', 'b'))).toMatchObject({ ingested: 2, failed: 0 });
  });

  it('leaves out a document the driver cannot encode or send', async () => {
    const { engine, stored } = setup((_name, docs) => {
      for (const doc of docs) {
        if (BSON.serialize(doc).length >= 16 * 1024 * 1024) throw new MongoInvalidArgumentError('Document is larger than the maximum size');
      }
    });
    const nul = { ...log('nul'), metadata: { 'a\u0000b': 1 } };
    const result = await engine.ingestReturning([log('a'), nul, log('x'.repeat(16 * 1024 * 1024)), log('b')]);
    expect(result).toMatchObject({ ingested: 2, unstored: [{ index: 1, refused: true }, { index: 2, refused: true }] });
    expect(result.rows.map((r) => r.message)).toEqual(['a', 'b']);
    expect(stored.logs.map((d: any) => d.message)).toEqual(['a', 'b']);
  });

  it('metrics: no point is stored when the exemplars fail', async () => {
    const { engine, stored } = setup((name) => { if (name === 'metric_exemplars') throw new Error('connection lost'); });
    expect(isWriteFailed(await engine.ingestMetrics([metric('a', [1])]))).toBe(true);
    expect(stored).toEqual({});
  });
});
