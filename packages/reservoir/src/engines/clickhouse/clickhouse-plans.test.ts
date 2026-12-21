// EXPLAIN-based checks for ClickHouse (plan CH-11): the queries behind log
// search and the new log and span capabilities read granules through the
// primary key, and text and span id filters reach the skip indexes meant for
// them. The engine runs every capability against a recording client; each
// query it sent is then explained with the same parameters, so the checks
// cover the SQL the engine really issues. Real server, no mocks.
//
// Run from packages/reservoir:
//   RESERVOIR_CONFORMANCE_REQUIRED=1 npx vitest run src/engines/clickhouse/clickhouse-plans.test.ts
// The database (default ux16_rch_plans) is dropped and recreated per run, so
// it must match CONFORMANCE_NAMESPACE_PATTERN; shared test databases are refused.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { TRACES_ALWAYS_BY_HOUR } from './traces-by-hour.js';
import { ClickHouseEngine } from './clickhouse-engine.js';
import { traceSpanMatchSql } from './apm-queries.js';
import { CONFORMANCE_NAMESPACE_PATTERN, isConformanceRequired } from '../../conformance/targets.js';
import type { LogRecord, SpanRecord, TextQuery, TraceRecord } from '../../core/types.js';

const PLANS_CONFIG = {
  host: 'localhost',
  port: 18123,
  database: `${process.env.RESERVOIR_CH_DATABASE ?? 'ux16_rch'}_plans`,
  username: 'default',
  password: '',
};

const LOWER_INDEX = 'idx_message_lower_ngram';

const P1 = '00000000-0000-4000-8000-00000000c1a1';
const P2 = '00000000-0000-4000-8000-00000000c1a2';
const FROM = new Date('2026-03-01T00:00:00.000Z');
const TO = new Date('2026-03-01T02:00:00.000Z');

interface RecordedQuery {
  query: string;
  query_params?: Record<string, unknown>;
}

/** One `ReadFromMergeTree` step of an `EXPLAIN indexes = 1` plan. */
interface ReadStep {
  table: string;
  /** Key columns the primary key condition uses (empty: whole-table scan). */
  primaryKey: string[];
  /** Skip indexes the read consults. */
  skipIndexes: string[];
}

/** Parses the read steps out of `EXPLAIN indexes = 1` text output. */
function readSteps(explain: string): ReadStep[] {
  const lines = explain.split('\n');
  const steps: ReadStep[] = [];
  for (let i = 0; i < lines.length; i++) {
    const head = /^(\s*)ReadFromMergeTree \(([^)]+)\)/.exec(lines[i]);
    if (!head) continue;
    const base = head[1].length;
    const step: ReadStep = { table: head[2], primaryKey: [], skipIndexes: [] };
    let section = '';
    let inKeys = false;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      const text = line.trim();
      if (text === '') break;
      const indent = line.length - line.trimStart().length;
      if (indent < base || (indent === base && text !== 'Indexes:')) break;
      if (indent === base) continue;
      if (indent === base + 2) {
        section = text;
        inKeys = false;
        continue;
      }
      if (text === 'Keys:') {
        inKeys = true;
        continue;
      }
      if (/^[A-Z][A-Za-z ]*:/.test(text)) inKeys = false;
      if (section === 'Skip' && text.startsWith('Name: ')) step.skipIndexes.push(text.slice('Name: '.length));
      else if (section === 'PrimaryKey' && inKeys) step.primaryKey.push(text);
    }
    steps.push(step);
  }
  return steps;
}

const phrase = (value: string): TextQuery => ({ all: [{ kind: 'phrase', value }], anyOf: [], none: [] });
const word = (value: string): TextQuery => ({ all: [{ kind: 'word', value }], anyOf: [], none: [] });

function seedLogs(): LogRecord[] {
  const logs: LogRecord[] = [];
  for (let i = 0; i < 2000; i++) {
    logs.push({
      time: new Date(FROM.getTime() + i * 3000),
      projectId: i % 2 === 0 ? P1 : P2,
      service: i % 3 === 0 ? 'worker' : 'api',
      level: i % 7 === 0 ? 'error' : 'info',
      message: `request ${i} Timeout talking to host-${i % 10}`,
      metadata: { hostname: `h${i % 4}`, status: 200 + (i % 3), http: { method: i % 2 === 0 ? 'GET' : 'POST' } },
      traceId: `trace-${i % 50}`,
      spanId: `span-${i}`,
      ...(i % 5 === 0 ? {} : { sessionId: `session-${i % 20}` }),
    });
  }
  return logs;
}

function seedSpans(): SpanRecord[] {
  const spans: SpanRecord[] = [];
  for (let i = 0; i < 500; i++) {
    const start = new Date(FROM.getTime() + i * 10_000);
    const legacy = i % 4 === 3;
    spans.push({
      time: start,
      spanId: `sp-${i}`,
      traceId: `tr-${i % 50}`,
      // Roots: every tenth span, plus some legacy spans.
      ...(i % 10 === 0 || i % 20 === 3 ? {} : { parentSpanId: `sp-${i - 1}` }),
      projectId: i % 2 === 0 ? P1 : P2,
      // P2 also carries a service whose spans have no kind (root fallback).
      serviceName: legacy && i % 2 === 1 ? 'legacy' : 'api',
      operationName: `op-${i % 5}`,
      startTime: start,
      endTime: new Date(start.getTime() + 20 + i),
      durationMs: 20 + i,
      ...(legacy && i % 2 === 1 ? {} : { kind: i % 10 === 0 ? ('SERVER' as const) : ('INTERNAL' as const) }),
      statusCode: i % 9 === 0 ? ('ERROR' as const) : ('OK' as const),
      attributes: { 'http.route': `/r/${i % 3}`, http: { status: 200 } },
      resourceAttributes: { 'service.version': '1.0.0' },
    });
  }
  return spans;
}

function seedTraces(spans: SpanRecord[]): TraceRecord[] {
  const byTrace = new Map<string, SpanRecord[]>();
  for (const span of spans) byTrace.set(span.traceId, [...(byTrace.get(span.traceId) ?? []), span]);
  return [...byTrace.entries()].map(([traceId, members]) => {
    const start = Math.min(...members.map((s) => s.startTime.getTime()));
    const end = Math.max(...members.map((s) => s.endTime.getTime()));
    return {
      traceId,
      projectId: members[0].projectId,
      serviceName: members[0].serviceName,
      startTime: new Date(start),
      endTime: new Date(end),
      durationMs: end - start,
      spanCount: members.length,
      error: members.some((s) => s.statusCode === 'ERROR'),
    };
  });
}

describe('clickhouse query plans', () => {
  let engine: ClickHouseEngine;
  let client: ClickHouseClient;
  let explainClient: ClickHouseClient;
  let querySpy: MockInstance<ClickHouseClient['query']>;
  let available = false;

  beforeAll(async () => {
    if (!CONFORMANCE_NAMESPACE_PATTERN.test(PLANS_CONFIG.database)) {
      throw new Error(`Refusing to reset ${PLANS_CONFIG.database}: not a conformance namespace`);
    }
    const admin = createClient({
      url: `http://${PLANS_CONFIG.host}:${PLANS_CONFIG.port}`,
      username: PLANS_CONFIG.username,
      password: PLANS_CONFIG.password,
    });
    try {
      await admin.query({ query: 'SELECT 1', format: 'JSONEachRow' });
    } catch (err) {
      await admin.close();
      if (isConformanceRequired()) throw new Error(`ClickHouse is not reachable at localhost:18123: ${String(err)}`);
      console.warn('ClickHouse not available at localhost:18123 - skipping plan checks');
      return;
    }
    await admin.command({ query: `DROP DATABASE IF EXISTS ${PLANS_CONFIG.database}` });
    await admin.close();

    const connection = {
      url: `http://${PLANS_CONFIG.host}:${PLANS_CONFIG.port}`,
      username: PLANS_CONFIG.username,
      password: PLANS_CONFIG.password,
      database: PLANS_CONFIG.database,
    };
    client = createClient(connection);
    explainClient = createClient(connection);
    querySpy = vi.spyOn(client, 'query');
    engine = new ClickHouseEngine(PLANS_CONFIG, {
      client, insertFlushMs: 50, traceSummaryFlushMs: 0, tracesByHourOptions: TRACES_ALWAYS_BY_HOUR,
    });
    await engine.connect();
    await engine.initialize();
    await engine.tracesByHourReady();

    const ingest = await engine.ingest(seedLogs());
    if (ingest.failed > 0) throw new Error(`Seeding logs failed: ${JSON.stringify(ingest.errors ?? [])}`);
    const spans = seedSpans();
    await engine.ingestSpans(spans);
    for (const trace of seedTraces(spans)) await engine.upsertTrace(trace);
    available = true;
  }, 120_000);

  afterAll(async () => {
    if (!available) return;
    await engine.disconnect();
    await client.close();
    await explainClient.close();
  });

  beforeEach(({ skip }) => {
    if (!available) skip();
  });

  /** Every query the engine sent while `run` executed. */
  async function recorded(run: () => Promise<unknown>): Promise<RecordedQuery[]> {
    querySpy.mockClear();
    await run();
    // Without the state checks around a read of traces by hour.
    return querySpy.mock.calls.map(([args]) => args as RecordedQuery).filter((q) => !/FROM (system\.|traces_hourly_state)/.test(q.query));
  }

  async function explain(call: RecordedQuery): Promise<{ text: string; steps: ReadStep[] }> {
    const resultSet = await explainClient.query({
      query: `EXPLAIN indexes = 1 ${call.query}`,
      query_params: call.query_params,
      format: 'TabSeparatedRaw',
    });
    const text = await resultSet.text();
    return { text, steps: readSteps(text) };
  }

  /**
   * The key subquery of a two-phase page query (`(time, id) IN (...)`): the
   * read that applies the filters. EXPLAIN of the outer query shows only the
   * row read by key, not the plan of the IN set.
   */
  function keySubquery(query: string): string | null {
    const marker = '(time, id) IN (';
    const start = query.indexOf(marker);
    if (start === -1) return null;
    let depth = 1;
    for (let i = start + marker.length; i < query.length; i++) {
      if (query[i] === '(') depth++;
      else if (query[i] === ')' && --depth === 0) return query.slice(start + marker.length, i);
    }
    return null;
  }

  /** The single logs read that applies the filters of the one query `run` sends. */
  async function logsReadOf(run: () => Promise<unknown>): Promise<ReadStep> {
    const calls = (await recorded(run)).filter((c) => !c.query.includes('count()'));
    expect(calls.length, 'one page query').toBe(1);
    const keys = keySubquery(calls[0].query);
    const { text, steps } = await explain(keys ? { ...calls[0], query: keys } : calls[0]);
    const logs = steps.filter((s) => s.table === `${PLANS_CONFIG.database}.logs`);
    expect(logs.length, text).toBe(1);
    return logs[0];
  }

  async function mutationCommands(): Promise<string[]> {
    const resultSet = await explainClient.query({
      query: `SELECT command FROM system.mutations WHERE database = {db:String} AND table = 'logs' ORDER BY create_time, mutation_id`,
      query_params: { db: PLANS_CONFIG.database },
      format: 'JSONEachRow',
    });
    return ((await resultSet.json()) as { command: string }[]).map((r) => r.command);
  }

  async function lowerIndexRows(): Promise<{ expr: string; type: string }[]> {
    const resultSet = await explainClient.query({
      query: `SELECT expr, type FROM system.data_skipping_indices WHERE database = {db:String} AND table = 'logs' AND name = {name:String}`,
      query_params: { db: PLANS_CONFIG.database, name: LOWER_INDEX },
      format: 'JSONEachRow',
    });
    return (await resultSet.json()) as { expr: string; type: string }[];
  }

  it('the plan reader tells an unbounded read apart', async () => {
    const { text, steps } = await explain({ query: "SELECT id FROM logs WHERE message != ''" });
    expect(steps.map((s) => s.table), text).toEqual([`${PLANS_CONFIG.database}.logs`]);
    expect(steps[0].primaryKey, text).not.toContain('project_id');
    expect(steps[0].skipIndexes, text).not.toContain(LOWER_INDEX);
  });

  describe('lowercase message index', () => {
    it('initialize adds the lowercase ngram index without a mutation', async () => {
      expect(await lowerIndexRows()).toEqual([{ expr: 'lowerUTF8(message)', type: 'ngrambf_v1' }]);
      expect((await mutationCommands()).filter((c) => c.includes(`MATERIALIZE INDEX ${LOWER_INDEX}`))).toEqual([]);
    });

    it('phrase search can skip granules with the lowercase index', async () => {
      const read = await logsReadOf(() => engine.query({ projectId: P1, from: FROM, to: TO, limit: 10, textQuery: phrase('Timeout talking') }));
      expect(read.skipIndexes).toContain(LOWER_INDEX);
      expect(read.primaryKey).toContain('project_id');
    });

    it('word search prefilters with the lowercase index', async () => {
      const read = await logsReadOf(() => engine.query({ projectId: P1, from: FROM, to: TO, limit: 10, textQuery: word('timeout') }));
      expect(read.skipIndexes).toContain(LOWER_INDEX);
      expect(read.primaryKey).toContain('project_id');
    });

    it('legacy substring search uses the lowercase index too', async () => {
      const read = await logsReadOf(() =>
        engine.query({ projectId: P1, from: FROM, to: TO, limit: 10, search: 'Timeout talking', searchMode: 'substring' }),
      );
      expect(read.skipIndexes).toContain(LOWER_INDEX);
    });
  });

  it('spanId uses its bloom filter', async () => {
    const read = await logsReadOf(() => engine.query({ projectId: P1, from: FROM, to: TO, limit: 10, spanId: 'span-42' }));
    expect(read.skipIndexes).toContain('idx_span_id');
    expect(read.primaryKey).toContain('project_id');
  });

  describe('new log and span queries are bounded by the primary key', () => {
    const cases: [string, (e: ClickHouseEngine) => Promise<unknown>][] = [
      ['histogram', (e) => e.histogram({ projectId: P1, from: FROM, to: TO, bucketSeconds: 60, textQuery: word('timeout') })],
      [
        'facets',
        (e) =>
          e.facets({
            projectId: [P1, P2],
            from: FROM,
            to: TO,
            fields: [{ builtin: 'level' }, { builtin: 'service' }, { builtin: 'hostname' }, { metadata: 'status' }, { metadata: 'http.method' }],
          }),
      ],
      ['metadata key discovery', (e) => e.discoverMetadataKeys({ projectId: [P1, P2], from: FROM, to: TO, sampleSize: 500 })],
      ['session list', (e) => e.listSessions({ projectId: P1, from: FROM, to: TO, limit: 5, service: 'api' })],
      [
        'session list next page',
        async (e) => {
          const first = await e.listSessions({ projectId: P1, from: FROM, to: TO, limit: 3 });
          expect(first.nextCursor, 'the corpus has more than one page').toBeDefined();
          return e.listSessions({ projectId: P1, from: FROM, to: TO, limit: 3, cursor: first.nextCursor });
        },
      ],
      ['session presence', (e) => e.hasSessions({ projectId: P1, from: FROM, to: TO })],
      ['operation stats', (e) => e.getOperationStats({ projectId: P1, from: FROM, to: TO })],
      ['operation stats root fallback', (e) => e.getOperationStats({ projectId: P2, service: 'legacy', from: FROM, to: TO })],
      ['latency histogram', (e) => e.getLatencyHistogram({ projectId: P1, operation: 'op-0', from: FROM, to: TO })],
      ['latency histogram root fallback', (e) => e.getLatencyHistogram({ projectId: P2, service: 'legacy', from: FROM, to: TO })],
      [
        'span search with operation and attribute filters',
        (e) =>
          e.querySpans({
            projectId: P1,
            from: FROM,
            to: TO,
            operation: 'op-2',
            attributeFilters: [{ key: 'http.status', op: 'equals', value: '200', include_missing: false }],
            sortBy: 'duration',
          }),
      ],
      [
        'trace operation match',
        (e) =>
          e.queryTraces({
            projectId: P1,
            from: FROM,
            to: TO,
            operation: 'op-0',
            serviceName: 'api',
            attributeFilters: [{ key: 'resource.service.version', op: 'equals', value: '1.0.0', include_missing: false }],
          }),
      ],
    ];

    it.each(cases)('%s', async (_name, run) => {
      const calls = await recorded(() => run(engine));
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        const { text, steps } = await explain(call);
        expect(steps.length, `no table read in:\n${text}`).toBeGreaterThan(0);
        for (const step of steps) {
          expect(step.primaryKey, `${step.table} read is not bounded by project_id:\n${call.query}\n${text}`).toContain('project_id');
        }
      }
    });

    // The spans read of the IN set is hidden by EXPLAIN; the span-match
    // subquery is explained on its own below.
    it('trace operation match reads the traces of the range through the primary key', async () => {
      const calls = await recorded(() => engine.queryTraces({ projectId: P1, from: FROM, to: TO, operation: 'op-0' }));
      expect(calls.length).toBe(2);
      for (const call of calls) {
        const { text, steps } = await explain(call);
        // Only traces a delete may have cut, by key.
        for (const step of steps.filter((s) => s.table === `${PLANS_CONFIG.database}.traces`)) expect(step.primaryKey, text).toContain('trace_id');
        const traces = steps.filter((s) => s.table === `${PLANS_CONFIG.database}.traces_hourly`);
        expect(traces.length, text).toBeGreaterThan(0);
        for (const step of traces) expect(step.primaryKey, text).toEqual(expect.arrayContaining(['project_id', 'hour']));
      }
    });

    it('equality on an attribute asks the attribute index, for spans and for traces', async () => {
      const scope = { projectId: P1, from: FROM, to: TO, attributeFilters: [{ key: 'user.id', op: 'equals' as const, value: 'nobody', include_missing: false }] };
      for (const run of [() => engine.querySpans(scope), () => engine.getSpanHeatmap({ ...scope, bucketSeconds: 60 })]) {
        const [first] = await recorded(run);
        const { text, steps } = await explain(first);
        const spans = steps.filter((s) => s.table === `${PLANS_CONFIG.database}.spans`);
        expect(spans[0]?.skipIndexes, text).toContain('idx_spans_attributes');
        expect(text).toMatch(/Name: idx_spans_attributes[\s\S]*?Granules: 0\//);
      }
      const queryParams: Record<string, unknown> = {};
      const match = traceSpanMatchSql(scope, queryParams)!;
      const { text } = await explain({ query: match.slice(match.indexOf('(SELECT') + 1, -1), query_params: queryParams });
      expect(text).toMatch(/Name: idx_spans_attributes[\s\S]*?Granules: 0\//);
    });

    it('the trace span-match subquery reads spans through the primary key', async () => {
      const queryParams: Record<string, unknown> = {};
      const match = traceSpanMatchSql(
        {
          projectId: P1,
          from: FROM,
          to: TO,
          operation: 'op-0',
          serviceName: 'api',
          attributeFilters: [{ key: 'http.status', op: 'equals', value: '200', include_missing: false }],
        },
        queryParams,
      );
      const prefix = '(project_id, trace_id) IN (';
      expect(match?.startsWith(prefix)).toBe(true);
      const subquery = (match as string).slice(prefix.length, -1);
      const { text, steps } = await explain({ query: subquery, query_params: queryParams });
      expect(steps.map((s) => s.table), text).toEqual([`${PLANS_CONFIG.database}.spans`]);
      expect(steps[0].primaryKey, text).toContain('project_id');
    });
  });

  describe('spans of a short range and of one trace', () => {
    const DAY = new Date('2026-04-01T00:00:00.000Z');
    const at = (hour: number) => new Date(DAY.getTime() + hour * 3_600_000);
    const TRACE = '11111111111111111111111111111111';

    /** Granules left after the last step of the indexes of the spans read, of all in the table. */
    const granules = (text: string): { read: number; all: number } => {
      const steps = [...text.matchAll(/Granules: (\d+)\/(\d+)/g)];
      expect(steps.length, text).toBeGreaterThan(0);
      return { read: Number(steps[steps.length - 1][1]), all: Number(steps[0][2]) };
    };

    beforeAll(async () => {
      if (!available) return;
      // A day of 480k spans, merged: 60 granules, 2.5 an hour.
      await client.command({
        query: `INSERT INTO spans (time, span_id, trace_id, project_id, service_name, operation_name, start_time, end_time, duration_ms)
                SELECT toDateTime64('2026-04-01 00:00:00', 3) + toIntervalMillisecond(number * 180) AS t, toString(number),
                  if(number = 240000, '${TRACE}', lower(hex(sipHash128(intDiv(number, 10))))), '${P1}', 'api', 'op', t, t + 1, 1000 FROM numbers(480000)`,
      });
      await client.command({ query: 'OPTIMIZE TABLE spans FINAL' });
    }, 60_000);

    const scope = (from: Date, to: Date) => ({ projectId: P1, from, to });
    const reads: [string, (e: ClickHouseEngine, range: ReturnType<typeof scope>) => Promise<unknown>][] = [
      ['list', (e, r) => e.querySpans(r)],
      ['aggregate', (e, r) => e.aggregateSpans(r)],
      ['service health', (e, r) => e.getServiceHealthStats(P1, r.from, r.to)],
      ['attribute filter', (e, r) => e.querySpans({ ...r, attributeFilters: [{ key: 'user.id', op: 'contains', value: 'u', include_missing: false }] })],
    ];
    it.each(reads)('%s: an hour reads its hour, not the day', async (_name, read) => {
      const [hour] = await recorded(() => read(engine, scope(at(10), new Date(at(11).getTime() - 1))));
      const { text } = await explain(hour);
      const { read: n, all } = granules(text);
      expect(all, text).toBeGreaterThanOrEqual(55);
      expect(n, text).toBeLessThanOrEqual(5);
      const [day] = await recorded(() => read(engine, scope(at(0), at(24))));
      expect(granules((await explain(day)).text).read).toBeLessThanOrEqual(60);
    });

    it('a trace is looked up without a time in a few granules', async () => {
      const [lookup] = await recorded(() => engine.getSpansByTraceId(TRACE, P1));
      const { text, steps } = await explain(lookup);
      expect(steps[0].skipIndexes, text).toContain('idx_spans_trace_id');
      expect(steps[0].primaryKey, text).toContain('trace_id');
      expect(granules(text).read, text).toBeLessThanOrEqual(3);
      expect(await engine.getSpansByTraceId(TRACE, P1)).toHaveLength(1);
    });
  });

  // Runs last: it rewrites the logs table's index state.
  describe('upgrade of an existing table', () => {
    it('adds the lowercase index on the next initialize without a mutation; older logs stay searchable', async () => {
      await client.command({
        query: `ALTER TABLE logs DROP INDEX IF EXISTS ${LOWER_INDEX}`,
        clickhouse_settings: { mutations_sync: '1' },
      });
      expect(await lowerIndexRows()).toEqual([]);
      const older = await engine.ingest([
        { time: new Date(FROM.getTime() + 500), projectId: P1, service: 'api', level: 'warn', message: 'Upgrade marker written before the index' },
      ]);
      expect(older.failed).toBe(0);
      const before = await mutationCommands();

      await engine.initialize();

      expect(await lowerIndexRows()).toEqual([{ expr: 'lowerUTF8(message)', type: 'ngrambf_v1' }]);
      expect(await mutationCommands(), 'initialize queued no mutation').toEqual(before);

      const newer = await engine.ingest([
        { time: new Date(FROM.getTime() + 700), projectId: P1, service: 'api', level: 'warn', message: 'UPGRADE MARKER written after the index' },
      ]);
      expect(newer.failed).toBe(0);
      const found = await engine.query({ projectId: P1, from: FROM, to: TO, limit: 10, textQuery: phrase('upgrade marker') });
      expect(found.logs.map((l) => l.message).sort()).toEqual([
        'UPGRADE MARKER written after the index',
        'Upgrade marker written before the index',
      ]);
    });
  });
});
