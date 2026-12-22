// What each engine makes of an insert that fails: a row nobody can store, or
// the service. Fake clients, so that every step a real failure can hit is reached.

import { BSON, MongoBulkWriteError, MongoInvalidArgumentError, MongoServerError } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { isWriteFailed } from '../core/ingest-outcome.js';
import type { LogRecord, MetricRecord, SpanRecord, TraceRecord } from '../core/types.js';
import { ClickHouseEngine } from './clickhouse/clickhouse-engine.js';
import { MongoDBEngine } from './mongodb/mongodb-engine.js';
import { TimescaleEngine } from './timescale/timescale-engine.js';

const CONFIG = { host: 'x', port: 1, database: 'x', username: 'x', password: 'x' };
const coded = (code: string, message = 'secret text of the row') => Object.assign(new Error(message), { code });

const UUID = '00000000-0000-4000-8000-000000000001';

const log = (message: string): LogRecord => ({ time: new Date(), projectId: 'p', service: 'api', level: 'info', message });
const logs = (...messages: string[]) => messages.map(log);
const span = (operationName: string): SpanRecord => ({
  time: new Date(), startTime: new Date(), endTime: new Date(), durationMs: 1, spanId: 's', traceId: 't',
  projectId: 'p', organizationId: UUID, serviceName: 'api', operationName,
});
const metric = (metricName: string, exemplars: number[] = []): MetricRecord => ({
  time: new Date(), projectId: UUID, organizationId: UUID, metricName, metricType: 'gauge', value: 1, serviceName: 'api',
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
    expect(stored().sort()).toEqual(['a', 'b', 'c']);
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
    expect(stored().sort()).toEqual(['a', 'b']);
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

describe('TimescaleDB, what it is known to refuse', () => {
  const T = new Date('2026-12-20T10:00:00Z');
  const at = (spanId: string, over: Partial<SpanRecord> = {}): SpanRecord => ({ ...span('op'), time: T, startTime: T, endTime: T, spanId, ...over });
  const deep = (levels: number) => JSON.parse('{"a":'.repeat(levels) + '1' + '}'.repeat(levels));

  /** The spans table with its key (time, span_id), and the traces table with its INTEGER column. */
  function setup(fail: (sql: string, nth: number) => Error | null = () => null) {
    let spans = new Map<string, { project: string; values: Record<string, any> }>();
    const traces = new Map<string, any[]>();
    const inserts: number[] = [];
    const statements: string[] = [];
    let nth = 0;
    const session = () => {
      let before = spans;
      return async (text: string, v: any[] = []) => {
        const sql = text.trim();
        statements.push(sql);
        const err = fail(sql, ++nth);
        if (err) throw err;
        if (sql === 'BEGIN' || sql.startsWith('SAVEPOINT')) before = new Map(spans);
        else if (sql.startsWith('ROLLBACK')) spans = before;
        else if (/INSERT INTO public\.spans/.test(sql)) {
          inserts.push(v[0].length);
          const next = new Map(spans);
          v[0].forEach((time: Date, i: number) => {
            if (Number.isNaN(time.getTime())) throw coded('22007');
            if (Math.abs(v[10][i]) > 2 ** 31) throw coded('22003');
            if (/\\u0000|\\ud83d/.test(v[14][i] ?? '') || v[1][i].includes('\0')) throw coded('22P05');
            const key = `${+time}|${v[1][i]}`;
            if (next.has(key)) throw coded('23505');
            next.set(key, { project: v[5][i], values: { attributes: v[14][i], durationMs: v[10][i] } });
          });
          spans = next;
        } else if (/JOIN public\.spans s/.test(sql)) {
          return { rows: v[0].flatMap((time: Date, i: number) => {
            const there = spans.get(`${+time}|${v[1][i]}`);
            return there ? [{ n: i + 1, own: there.project === v[2][i] }] : [];
          }) };
        } else if (/INSERT INTO public\.traces/.test(sql)) {
          for (let i = 0; i < v.length; i += 11) {
            if (Math.abs(v[i + 8]) > 2 ** 31) throw coded('22003');
            if (v[i + 3] === 'refused') throw coded('54000');
          }
          for (let i = 0; i < v.length; i += 11) traces.set(v[i], v.slice(i, i + 11));
        }
        return { rows: [] };
      };
    };
    const pool = { query: session(), connect: async () => ({ query: session(), release: vi.fn(), on: vi.fn(), off: vi.fn() }) };
    const engine = new TimescaleEngine(CONFIG, { pool: pool as never, skipInitialize: true });
    return { engine, inserts, statements, traces, ids: () => [...spans.keys()].map((k) => k.split('|')[1]), spans: () => [...spans.values()] };
  }

  it('spans sent again count as stored, and the new ones next to them go in', async () => {
    const { engine, ids, inserts } = setup();
    await engine.ingestSpans([at('a'), at('b')]);
    expect(await engine.ingestSpans([at('a'), at('b')])).toMatchObject({ ingested: 2, failed: 0, repeated: [0, 1] });
    const mixed = await engine.ingestSpans([at('a'), at('new'), at('b')]);
    expect(mixed).toMatchObject({ ingested: 3, failed: 0, repeated: [0, 2] });
    expect(ids()).toEqual(['a', 'b', 'new']);
    expect(inserts).toEqual([2, 2, 3, 1]);
  });

  it('a span id another project has at that time is refused with its own reason', async () => {
    const { engine, ids } = setup();
    await engine.ingestSpans([at('a', { projectId: 'staging' })]);
    const result = await engine.ingestSpans([at('a', { projectId: 'prod' }), at('b', { projectId: 'prod' })]);
    expect(result).toMatchObject({ ingested: 1, failed: 1, unstored: [{ index: 0, refused: true, reason: 'id_taken' }] });
    expect(result.repeated).toEqual([]);
    expect(ids()).toEqual(['a', 'b']);
  });

  it('two spans of one batch with the same key', async () => {
    const { engine } = setup();
    expect(await engine.ingestSpans([at('a'), at('a'), at('a', { projectId: 'other' })])).toMatchObject({
      ingested: 2, repeated: [1], unstored: [{ index: 2, refused: true, reason: 'id_taken' }],
    });
  });

  it('repeated, refused and new spans in one batch', async () => {
    const { engine, ids } = setup();
    await engine.ingestSpans([at('a')]);
    const batch = [at('bad', { time: new Date(NaN) }), at('a'), at('b'), at('worse', { attributes: deep(101) })];
    expect(await engine.ingestSpans(batch)).toMatchObject({
      ingested: 2, repeated: [1], unstored: [{ index: 0, refused: true }, { index: 3, refused: true }],
    });
    expect(ids()).toEqual(['a', 'b']);
  });

  it('a huge message costs itself, not the logs next to it', async () => {
    const { engine, stored, statements } = (() => {
      const committed: string[] = [];
      const seen: string[] = [];
      const session = () => {
        let open: string[] = [];
        return async (text: string, v: any[] = []) => {
          const sql = text.trim();
          if (sql === 'BEGIN') open = [];
          else if (sql === 'COMMIT') committed.push(...open);
          else if (sql.startsWith('INSERT')) {
            seen.push(v[4].map((m: string) => m[0]).join(''));
            if (v[4].some((m: string) => m.length > 1_000_000)) throw coded('54000');
            open.push(...v[4]);
            return { rows: v[4].map((message: string) => ({ id: message, time: T, message })) };
          }
          return { rows: [] };
        };
      };
      const pool = { query: session(), connect: async () => ({ query: session(), release: vi.fn(), on: vi.fn(), off: vi.fn() }) };
      return { engine: new TimescaleEngine(CONFIG, { pool: pool as never, skipInitialize: true }), stored: committed, statements: seen };
    })();
    const result = await engine.ingestReturning(logs('a', 'b', 'X'.repeat(2_000_000), 'c', 'd'));
    expect(result).toMatchObject({ ingested: 4, unstored: [{ index: 2, refused: true }] });
    expect(result.rows.map((r) => r.message)).toEqual(['a', 'b', 'c', 'd']);
    expect(stored).toEqual(['a', 'b', 'c', 'd']);
    expect(statements).toEqual(['abXcd', 'abcd', 'X']);
  });

  it('is a failed write when the spans that are there cannot be read', async () => {
    const { engine } = setup((sql) => (sql.includes('JOIN public.spans') ? new Error('connection lost') : null));
    await engine.ingestSpans([at('a')]);
    expect(isWriteFailed(await engine.ingestSpans([at('a'), at('b')]))).toBe(true);
  });

  it('80 bad rows spread over 8,192 cost one more insert', async () => {
    const { engine, inserts } = setup();
    const batch = Array.from({ length: 8192 }, (_, i) => at(`s${i}`, i % 102 === 0 && i < 8160 ? { time: new Date(NaN) } : {}));
    const result = await engine.ingestSpans(batch);
    expect(result).toMatchObject({ ingested: 8112, failed: 80 });
    expect(isWriteFailed(result)).toBe(false);
    expect(inserts).toEqual([8192, 8112]);
  });

  it('keeps the end of a span longer than an INTEGER of milliseconds, and what holds a NUL or half an emoji', async () => {
    const { engine, spans } = setup();
    const batch = [at('long', { durationMs: 3e9 }), at('cut', { attributes: { 'k\0': 'x \ud83d' } })];
    expect(await engine.ingestSpans(batch)).toMatchObject({ ingested: 2, failed: 0 });
    expect(spans().map((s) => s.values)).toEqual([
      { attributes: null, durationMs: 2147483647 },
      { attributes: '{"k":"x \ufffd"}', durationMs: 1 },
    ]);
  });

  it('lifts the limit on unpacking compressed rows once, for the transaction', async () => {
    let limited = true;
    const { engine, statements, ids } = setup((sql) => {
      if (sql.includes('max_tuples_decompressed')) limited = false;
      return limited && sql.includes('INSERT INTO') ? coded('53400') : null;
    });
    expect(await engine.ingestSpans([at('old')])).toMatchObject({ ingested: 1 });
    expect(ids()).toEqual(['old']);
    expect(statements.map((s) => s.split(' ')[0])).toEqual(['WITH', 'BEGIN', 'SELECT', 'WITH', 'COMMIT']);
  });

  const summary = (traceId: string, over: Partial<TraceRecord> = {}): TraceRecord => ({
    traceId, projectId: 'p', serviceName: 'api', startTime: T, endTime: T, durationMs: 1, spanCount: 1, error: false, ...over,
  });

  it('trace summaries: clamps the duration and leaves out only what the table cannot hold', async () => {
    const { engine, traces, statements } = setup();
    const result = await engine.upsertTraces([
      summary('long', { endTime: new Date(T.getTime() + 30 * 86_400_000), durationMs: 30 * 86_400_000 }), summary('x', { serviceName: 'refused' }), summary('good'),
    ]);
    expect(result).toEqual({ refused: 1 });
    expect([...traces.keys()].sort()).toEqual(['good', 'long']);
    expect(traces.get('long')![8]).toBe(2147483647);
    expect(statements[0]).toMatch(/LEAST\(2147483647, EXTRACT/);
  });

  it('trace summaries: a lost connection still rejects', async () => {
    const { engine } = setup((sql) => (sql.includes('INTO public.traces') ? new Error('connection lost') : null));
    await expect(engine.upsertTraces([summary('a')])).rejects.toThrow('connection lost');
  });

  it('trace summaries: the spans are counted again after a batch with repeated ones', async () => {
    const { engine, statements } = setup();
    await engine.upsertTraces([summary('a', { recount: true }), summary('b')]);
    expect(statements.filter((s) => s.startsWith('UPDATE public.traces'))).toHaveLength(1);
  });
});

describe('ClickHouse', () => {
  function setup(bad: string[], opts: { insert?: (table: string, nth: number) => Error | null; columns?: () => unknown[] } = {}) {
    const stored: Record<string, string[]> = {};
    const inserts: string[] = [];
    const nameOf = (row: any) => String(row.message ?? row.operation_name ?? row.metric_name ?? row.exemplar_value ?? row.service_name);
    const client = {
      insert: vi.fn(async ({ table, values }: any) => {
        inserts.push(table);
        const err = opts.insert?.(table, inserts.length);
        if (err) throw err;
        if (values.some((row: any) => bad.includes(nameOf(row)))) throw coded('25');
        if (!isCheck(table)) (stored[table] ??= []).push(...values.map(nameOf));
      }),
      query: vi.fn(async () => ({
        json: async () => (opts.columns ?? (() => [{ name: 'message', type: 'String' }, { name: 'level', type: "Enum8('a\\'b' = 1)" }]))(),
      })),
      close: vi.fn(),
    };
    const engine = new ClickHouseEngine(CONFIG, { client: client as never, skipInitialize: true });
    return { engine, client, inserts, stored };
  }
  function isCheck(table: string) { return table.startsWith('FUNCTION'); }
  const real = (inserts: string[]) => inserts.filter((t) => !isCheck(t));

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
    ['the rows cannot be checked', { insert: (t: string) => coded(t === 'logs' ? '27' : '241') }, 1],
    ['the service fails on the rest', { insert: (t: string, nth: number) => (t === 'logs' && nth > 1 ? coded('241') : null) }, 2],
  ])('is a failed write when %s', async (name, opts, writes) => {
    const { engine, inserts, stored } = setup(['bad'], opts);
    const result = await engine.ingest(logs('a', name.startsWith('the rows are fine') ? 'b' : 'bad'));
    expect(isWriteFailed(result)).toBe(true);
    expect(result).toMatchObject({ ingested: 0, failed: 2 });
    expect(real(inserts)).toHaveLength(writes);
    expect(stored).toEqual({});
  });

  it('an id that is no UUID is left out without a search', async () => {
    const { engine, inserts, stored } = setup(['bad'], { insert: (_t, nth) => (nth <= 2 ? coded('376') : null) });
    const batch = logs('a', 'b', 'c', 'd').map((l, i) => ({ ...l, id: i % 2 ? 'x' : UUID }));
    expect(await engine.ingest(batch)).toMatchObject({ ingested: 2, unstored: [{ index: 1, refused: true }, { index: 3, refused: true }] });
    expect(stored.logs).toEqual(['a', 'c']);
    expect(inserts).toHaveLength(4);
  });

  describe('a user that may not use null()', () => {
    const denied = (then: (table: string, nth: number) => Error | null = () => null) =>
      ({ insert: (t: string, nth: number) => (isCheck(t) ? coded('497') : then(t, nth)) });

    it('has the rows inserted in pieces, and the refused one left out', async () => {
      const { engine, stored } = setup(['bad'], denied());
      const result = await engine.ingestReturning(logs('a', 'b', 'bad', 'c'));
      expect(result).toMatchObject({ ingested: 3, unstored: [{ index: 2, refused: true }] });
      expect(result.rows.map((r) => r.message)).toEqual(['a', 'b', 'c']);
      expect(stored.logs.sort()).toEqual(['a', 'b', 'c']);
    });

    it('hears which rows are not in when the service fails halfway', async () => {
      // 1: the batch, 2: the check, 3: the batch again, 4: a and b, then nothing.
      const { engine, stored } = setup(['bad'], denied((_t, nth) => (nth > 4 ? coded('241') : null)));
      const result = await engine.ingest(logs('a', 'b', 'c', 'bad'));
      expect(stored.logs).toEqual(['a', 'b']);
      expect(result).toMatchObject({ ingested: 2, unstored: [{ index: 2, refused: false }, { index: 3, refused: false }] });
      expect(isWriteFailed(result)).toBe(false);
    });

    it('is asked for the batch again when none is in', async () => {
      const { engine, stored } = setup(['bad'], denied((_t, nth) => (nth > 1 ? coded('241') : null)));
      expect(isWriteFailed(await engine.ingest(logs('a', 'bad')))).toBe(true);
      expect(stored).toEqual({});
    });
  });

  it('stores a row with half an emoji after cleaning it', async () => {
    const { engine, stored } = setup(['cut \ud83d']);
    expect(await engine.ingest(logs('a', 'cut \ud83d'))).toMatchObject({ ingested: 2, failed: 0 });
    expect(stored).toEqual({ logs: ['a', 'cut \ufffd'] });
  });

  it('rows of more than 100 days are written with that limit lifted, a table with too many parts is the service', async () => {
    const partitions = setup([], { insert: (_t, nth) => (nth === 1 ? coded('252', 'Too many partitions for single INSERT block (more than 100)') : null) });
    expect(await partitions.engine.ingest(logs('a'))).toMatchObject({ ingested: 1 });
    const parts = setup([], { insert: () => coded('252', 'Too many parts (3000). Merges are processing significantly slower than inserts') });
    expect(isWriteFailed(await parts.engine.ingest(logs('a')))).toBe(true);
    expect(parts.inserts).toHaveLength(1);
  });

  it('clamps a duration UInt32 would wrap around', async () => {
    const { engine, client } = setup([]);
    await engine.ingestSpans([{ ...span('a'), durationMs: 5e9 }, { ...span('b'), durationMs: -3 }]);
    expect(client.insert.mock.calls[0][0].values.map((r: any) => r.duration_ms)).toEqual([4294967295, 0]);
  });

  it('a trace summary it cannot read is counted, not thrown', async () => {
    const { engine, stored } = setup(['bad']);
    const trace = (serviceName: string): TraceRecord => ({ traceId: 't', projectId: 'p', serviceName, startTime: new Date(), endTime: new Date(), durationMs: 1, spanCount: 1, error: false });
    expect(await engine.upsertTraces([trace('a'), trace('bad')])).toEqual({ refused: 1 });
    expect(stored.traces).toEqual(['a']);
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
    Object.defineProperty(inner, 'usesTotals', { value: true, configurable: true });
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

  it.each([
    ['nothing set: the journal, and no word on w', undefined, { writeConcern: { journal: true } }],
    ['w in the connection string is kept', { w: 'majority', wtimeoutMS: 5000 }, { writeConcern: { w: 'majority', wtimeoutMS: 5000, journal: true } }],
    ['journal=false is a choice', { w: 1, journal: false }, {}],
    ['w=0 too', { w: 0 }, {}],
  ])('write concern, %s', async (_name, writeConcern, expected) => {
    const options: unknown[] = [];
    const collection = () => ({
      insertMany: async (docs: unknown[], opts: unknown) => { options.push(opts); return { insertedCount: docs.length }; },
      bulkWrite: async (_ops: unknown[], opts: unknown) => { options.push(opts); return {}; },
    });
    const engine = new MongoDBEngine(CONFIG, { client: { writeConcern } as never, skipInitialize: true });
    Object.assign(engine as any, {
      getDb: () => ({ collection }), logsCol: collection, spansCol: collection, tracesCol: collection,
      beforeVolumeInsert: async () => null, afterVolumeInsert: async () => undefined,
    });
    Object.defineProperty(engine, 'usesTotals', { value: false });
    await engine.ingest(logs('a'));
    await engine.ingestReturning(logs('a'));
    await engine.ingestSpans([span('a')]);
    await engine.ingestMetrics([metric('a', [1])]);
    await engine.upsertTraces([{ traceId: 't', projectId: 'p', serviceName: 's', startTime: new Date(), endTime: new Date(), durationMs: 1, spanCount: 1, error: false }]);
    expect(options).toEqual(Array(6).fill({ ...expected, ordered: false }));
  });

  it('some written and no word on the others is a failed write', async () => {
    const { engine } = setup(() => { throw bulk(1, []); });
    expect(isWriteFailed(await engine.ingest(logs('a', 'b')))).toBe(true);
  });

  it.each([
    ['a timeout: stored on the primary', 64, false],
    ['a concern the set can never meet: the same', 100, false],
    ['the primary steps down, and may roll them back', 11602, true],
    ['the primary stops', 91, true],
  ])('every row written, then a write concern error, %s', async (_name, code, failed) => {
    const { engine } = setup(() => { throw Object.assign(bulk(2, []), { result: { insertedCount: 2, getWriteConcernError: () => ({ code }) } }); });
    expect(isWriteFailed(await engine.ingest(logs('a', 'b')))).toBe(failed);
  });

  it('leaves out a document nested too deep, whether it is reported alone or for the whole message', async () => {
    const deep = (levels: number) => ({ ...log('deep'), metadata: JSON.parse('{"a":'.repeat(levels) + '1' + '}'.repeat(levels)) });
    const alone = setup(() => { throw bulk(1, [{ index: 1, code: 15 }]); });
    expect(await alone.engine.ingest([log('a'), deep(185)])).toMatchObject({ ingested: 1, unstored: [{ index: 1, refused: true }] });
    const whole = setup((_name, docs) => {
      // The driver wraps the answer of the server in a bulk error without write errors.
      if (docs.some((d) => d.message === 'deep')) throw new MongoBulkWriteError(new MongoServerError({ message: 'BSONObj exceeds maximum nested object depth: 200', code: 15 }) as never, { insertedCount: 0 } as never);
    });
    const result = await whole.engine.ingestReturning([log('a'), deep(210), log('b')]);
    expect(result).toMatchObject({ ingested: 2, unstored: [{ index: 1, refused: true }] });
    expect(whole.stored.logs.map((d: any) => d.message)).toEqual(['a', 'b']);
  });

  describe('a time-series collection reports every log after a refused one with it', () => {
    /** Refuses the messages that start with BAD, and what comes after them. */
    const timeSeries = (onInsert: (nth: number) => void = () => undefined) => {
      const inserts: number[] = [];
      const stored: string[] = [];
      const s = setup(() => undefined);
      (s.engine as any).logsCol = () => ({
        insertMany: async (docs: any[]) => {
          inserts.push(docs.length);
          onInsert(inserts.length);
          const at = docs.findIndex((d) => d.message.startsWith('BAD'));
          const taken = at < 0 ? docs : docs.slice(0, at);
          stored.push(...taken.map((d) => d.message));
          if (at >= 0) throw bulk(at, docs.slice(at).map((_, i) => ({ index: at + i, code: 10334 })));
          return { insertedCount: docs.length };
        },
      });
      return { engine: s.engine, inserts, stored };
    };

    it('only the guilty one is refused, the others are stored once', async () => {
      const { engine, inserts, stored } = timeSeries();
      const names = Array.from({ length: 20 }, (_, i) => (i === 7 ? `BAD${'x'.repeat(2_000_000)}` : `m${i}`));
      const result = await engine.ingestReturning(logs(...names));
      expect(result).toMatchObject({ ingested: 19, unstored: [{ index: 7, refused: true }] });
      expect(result.rows).toHaveLength(19);
      expect(stored.sort()).toEqual(names.filter((_, i) => i !== 7).sort());
      expect(inserts).toEqual([20, 12, 1]);
    });

    it('several of them, none of which stands out', async () => {
      const { engine, stored } = timeSeries();
      const result = await engine.ingest(logs('BAD0', 'a', 'BAD1', 'BAD2', 'b', 'c', 'BAD3'));
      expect(result.unstored).toEqual([0, 2, 3, 6].map((index) => ({ index, refused: true })));
      expect(stored.sort()).toEqual(['a', 'b', 'c']);
    });

    it('a connection lost meanwhile: the logs that are not in are reported, not as refused', async () => {
      const { engine, stored } = timeSeries((nth) => { if (nth === 2) throw new Error('connection lost'); });
      const result = await engine.ingest(logs('a', 'BAD', 'b', 'c'));
      expect(stored).toEqual(['a']);
      expect(isWriteFailed(result)).toBe(false);
      expect(result.unstored).toEqual([1, 2, 3].map((index) => ({ index, refused: false })));
    });
  });

  it('trace summaries: one refused for its content is counted, a failure rejects', async () => {
    const trace = (traceId: string): TraceRecord => ({ traceId, projectId: 'p', serviceName: 's', startTime: new Date(), endTime: new Date(), durationMs: 1, spanCount: 1, error: false });
    const { engine } = setup(() => undefined);
    Object.defineProperty(engine, 'usesTotals', { value: false, configurable: true });
    const answer = (code: number) => {
      (engine as any).tracesCol = () => ({ bulkWrite: async () => { throw Object.assign(bulk(0, [{ index: 0, code }]), { result: { upsertedCount: 1 } }); } });
      return engine.upsertTraces([trace('a'), trace('b')]);
    };
    expect(await answer(2)).toEqual({ refused: 1 });
    await expect(answer(11600)).rejects.toThrow();
  });

  it('cleans or leaves out a document the driver cannot encode or send', async () => {
    const { engine, stored } = setup((_name, docs) => {
      for (const doc of docs) {
        if (BSON.serialize(doc).length >= 16 * 1024 * 1024) throw new MongoInvalidArgumentError('Document is larger than the maximum size');
      }
    });
    const nul = { ...log('nul'), metadata: { 'a\u0000b': 1 } };
    const result = await engine.ingestReturning([log('a'), nul, log('x'.repeat(16 * 1024 * 1024)), log('b')]);
    expect(result).toMatchObject({ ingested: 3, unstored: [{ index: 2, refused: true }] });
    expect(result.rows.map((r) => r.message)).toEqual(['a', 'nul', 'b']);
    // The key is stored without its NUL.
    expect(stored.logs.map((d: any) => [d.message, d.metadata])).toEqual([['a', null], ['nul', { ab: 1 }], ['b', null]]);
  });

  it('metrics: no point is stored when the exemplars fail', async () => {
    const { engine, stored } = setup((name) => { if (name === 'metric_exemplars') throw new Error('connection lost'); });
    expect(isWriteFailed(await engine.ingestMetrics([metric('a', [1])]))).toBe(true);
    expect(stored).toEqual({});
  });
});
