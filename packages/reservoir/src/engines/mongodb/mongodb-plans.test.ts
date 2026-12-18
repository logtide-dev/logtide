// ============================================================================
// MongoDB query plans: the new log and span queries use indexes
// ============================================================================
// Needs the reservoir test containers (MongoDB 7 on 27017). Own database
// `<database>_plans` (default `ux16_rmg_plans`), dropped before and after the
// run. The engine runs with default options, so `logs` is a time-series
// collection like production and its queries run on the bucket indexes.
//
//   RESERVOIR_CONFORMANCE_REQUIRED=1 npx vitest run src/engines/mongodb/mongodb-plans.test.ts
//
// Every explain is checked on its winning plans only: at least one IXSCAN and
// no COLLSCAN. A COLLSCAN means a pipeline lost its leading `$match` on
// project and time; fix the pipeline, not the index set.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Collection, MongoClient, type Db, type Document } from 'mongodb';
import { isConformanceRequired } from '../../conformance/index.js';
import type { LogRecord, MetadataFilter, SpanKind, SpanRecord, StorageConfig, TraceQueryParams } from '../../core/types.js';
import { MongoDBEngine } from './mongodb-engine.js';
import { ATTRIBUTE_TOKENS_RARE } from './attribute-tokens.js';
import { MongoDBQueryTranslator } from './query-translator.js';
import { discoverKeysPipeline, facetsPipeline, histogramPipeline, listSessionsPipeline, sessionMatch } from './log-analytics.js';
import { buildSpanFilter, latencyHistogramPipeline, operationStatsPipeline, spanAggregatePipeline, spanSort, traceMatchPipeline, traceSort } from './apm-queries.js';
import { SPAN_TIME_INDEX, totalsSource } from './span-source.js';

const BASE_DATABASE = process.env.RESERVOIR_MG_DATABASE ?? 'ux16_rmg';
const PLANS_DATABASE = `${BASE_DATABASE}_plans`;
const SERVER_URL = 'mongodb://localhost:27017/';

const CONFIG: StorageConfig = { host: 'localhost', port: 27017, database: PLANS_DATABASE, username: '', password: '' };

const PROJECTS = ['00000000-0000-4000-8000-0000000a1a01', '00000000-0000-4000-8000-0000000a1a02'];
const PROJECT = PROJECTS[0];
const BASE = Date.UTC(2026, 2, 3, 0, 0, 0);
const HOUR = 3_600_000;
const LOG_COUNT = 2000;
const SPAN_COUNT = 500;
/** Logs and spans cover 48 hours; the queries read a 6 hour window of it. */
const WINDOW = { from: new Date(BASE + 20 * HOUR), to: new Date(BASE + 26 * HOUR) };

const SERVICES = ['api', 'worker', 'billing', 'mailer'];
const LEVELS: LogRecord['level'][] = ['debug', 'info', 'warn', 'error', 'critical'];
const OPERATIONS = ['GET /users', 'POST /orders', 'GET /health', 'consume billing', 'render page'];
const KINDS: SpanKind[] = ['SERVER', 'CLIENT', 'INTERNAL', 'CONSUMER'];

let engine: MongoDBEngine | null = null;
let raw: MongoClient | null = null;
const translator = new MongoDBQueryTranslator();

function db(): Db {
  if (!raw) throw new Error('MongoDB plans client is not available');
  return raw.db(PLANS_DATABASE);
}

function seedLogs(): LogRecord[] {
  return Array.from({ length: LOG_COUNT }, (_, i) => ({
    time: new Date(BASE + Math.floor((i * 48 * HOUR) / LOG_COUNT)),
    projectId: PROJECTS[i % 2],
    service: SERVICES[i % SERVICES.length],
    level: LEVELS[i % LEVELS.length],
    message: i % 7 === 0 ? `request timeout after ${i} ms` : `request ${i} served`,
    metadata: {
      hostname: `host-${i % 5}`,
      status: i % 3 === 0 ? 500 : 200,
      http: { method: i % 2 === 0 ? 'GET' : 'POST' },
    },
    ...(i % 4 === 0 ? { sessionId: `session-${i % 40}` } : {}),
  }));
}

function seedSpans(): SpanRecord[] {
  return Array.from({ length: SPAN_COUNT }, (_, i) => {
    const start = new Date(BASE + Math.floor((i * 48 * HOUR) / SPAN_COUNT));
    const durationMs = 1 + ((i * 37) % 900);
    return {
      time: start,
      spanId: `span-${i}`,
      traceId: `trace-${Math.floor(i / 5)}`,
      ...(i % 5 === 0 ? {} : { parentSpanId: `span-${i - (i % 5)}` }),
      projectId: PROJECTS[Math.floor(i / 5) % 2],
      serviceName: SERVICES[i % SERVICES.length],
      operationName: OPERATIONS[i % OPERATIONS.length],
      startTime: start,
      endTime: new Date(start.getTime() + durationMs),
      durationMs,
      kind: KINDS[i % KINDS.length],
      statusCode: i % 11 === 0 ? 'ERROR' : 'OK',
      attributes: { 'http.route': `/r/${i % 9}`, 'request.id': `req-${i}` },
    };
  });
}

/** Every `winningPlan` object of an explain output, at any depth (find, aggregate, time-series unpacking). */
function winningPlans(explain: unknown): unknown[] {
  const found: unknown[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'winningPlan') found.push(value);
      else if (key !== 'rejectedPlans') visit(value);
    }
  };
  visit(explain);
  return found;
}

/** The winning plans read an index and never scan the collection; returns them as text for index-name checks. */
function expectIndexed(explain: Document): string {
  const plans = winningPlans(explain);
  expect(plans.length, 'explain has a winning plan').toBeGreaterThan(0);
  const text = JSON.stringify(plans);
  expect(text, 'winning plan reads an index').toContain('"IXSCAN"');
  expect(text, 'winning plan never scans the whole collection').not.toContain('COLLSCAN');
  return text;
}

async function explainAggregate(collection: string, pipeline: Document[]): Promise<Document> {
  return db().collection(collection).aggregate(pipeline, { allowDiskUse: true }).explain('queryPlanner');
}

const logScope = { projectId: PROJECT, ...WINDOW };

describe('mongodb query plans', () => {
  beforeAll(async () => {
    const client = new MongoClient(SERVER_URL, { serverSelectionTimeoutMS: 3000 });
    try {
      await client.connect();
      await client.db(PLANS_DATABASE).dropDatabase();
    } catch (err) {
      await client.close().catch(() => undefined);
      if (isConformanceRequired()) throw new Error(`MongoDB plan checks required but MongoDB is unreachable: ${String(err)}`, { cause: err });
      console.warn(`MongoDB plan checks skipped: ${String(err)}. Set RESERVOIR_CONFORMANCE_REQUIRED=1 to make this a failure.`);
      return;
    }
    raw = client;
    engine = new MongoDBEngine(CONFIG);
    await engine.connect();
    await engine.initialize();

    const logs = await engine.ingest(seedLogs());
    if (logs.failed > 0) throw new Error(`Seeding plan logs failed: ${JSON.stringify(logs.errors ?? [])}`);
    const spans = seedSpans();
    const ingested = await engine.ingestSpans(spans);
    if (ingested.failed > 0) throw new Error(`Seeding plan spans failed: ${JSON.stringify(ingested.errors ?? [])}`);
    const traces = new Map<string, SpanRecord[]>();
    for (const span of spans) traces.set(span.traceId, [...(traces.get(span.traceId) ?? []), span]);
    for (const [traceId, members] of traces) {
      const root = members[0];
      const endTime = new Date(Math.max(...members.map((s) => s.endTime.getTime())));
      await engine.upsertTrace({
        traceId,
        projectId: root.projectId,
        serviceName: root.serviceName,
        rootServiceName: root.serviceName,
        rootOperationName: root.operationName,
        startTime: root.startTime,
        endTime,
        durationMs: endTime.getTime() - root.startTime.getTime(),
        spanCount: members.length,
        error: members.some((s) => s.statusCode === 'ERROR'),
      });
    }
  }, 120_000);

  beforeEach(({ skip }) => {
    if (!engine) skip();
  });

  afterAll(async () => {
    await engine?.disconnect();
    await raw?.db(PLANS_DATABASE).dropDatabase().catch(() => undefined);
    await raw?.close();
    engine = null;
    raw = null;
  });

  it('initialize creates idx_span_operation_time on spans', async () => {
    const indexes = await db().collection('spans').indexes();
    const index = indexes.find((i) => i.name === 'idx_span_operation_time');
    expect(index?.key).toEqual({ project_id: 1, operation_name: 1, time: -1 });
  });

  it('the logs collection is time-series, so log plans run on its bucket indexes', async () => {
    const [info] = await db().listCollections({ name: 'logs' }).toArray();
    expect(info.type).toBe('timeseries');
  });

  it('a text query stays on the project-time index', async () => {
    const native = translator.translateQuery({
      ...logScope,
      limit: 50,
      textQuery: { all: [{ kind: 'word', value: 'timeout' }], anyOf: [[{ kind: 'phrase', value: 'after' }, { kind: 'word', value: 'served' }]], none: [] },
    });
    const { sort, limit } = native.metadata as { sort: Document; limit: number };
    const explain = await db().collection('logs').find(native.query as Document).sort(sort).limit(limit + 1).explain('queryPlanner');
    expectIndexed(explain);
  });

  it('a filtered count stays on an index', async () => {
    const native = translator.translateCount({ ...logScope, service: 'api', exclude: { level: ['debug'] } });
    const explain = await db().collection('logs').find(native.query as Document).explain('queryPlanner');
    expectIndexed(explain);
  });

  it('the histogram stays on an index', async () => {
    const filter = translator.buildLogFilter({ ...logScope, level: ['error', 'critical'] });
    expectIndexed(await explainAggregate('logs', histogramPipeline(filter, 300_000)));
  });

  /** Aggregation stage names of an explain, outermost first. */
  const stageNames = (explain: Document): string[] =>
    ((explain.stages ?? []) as Document[]).map((stage) => Object.keys(stage)[0]);

  it('facets stay on an index and sort the newest logs bucket by bucket', async () => {
    const scope = translator.buildLogFilter(logScope);
    const filter = translator.buildLogFilter({ ...logScope, service: 'api' });
    const fields = [{ builtin: 'level' as const }, { builtin: 'hostname' as const }, { metadata: 'http.method' }];
    const explain = await explainAggregate('logs', facetsPipeline('logs', [scope], filter, fields, 10, 2_000_000, 100_000));
    expectIndexed(explain);
    expect(stageNames(explain)).toContain('$_internalBoundedSort');
    expect(stageNames(explain), 'no blocking sort of the window').not.toContain('$sort');
  });

  it('multi-project facets sort bucket by bucket too', async () => {
    const scopes = PROJECTS.map((projectId) => translator.buildLogFilter({ projectId, ...WINDOW }));
    const filter = translator.buildLogFilter({ projectId: PROJECTS, ...WINDOW });
    const explain = await explainAggregate('logs', facetsPipeline('logs', scopes, filter, [{ builtin: 'level' }], 10, 2_000_000, 100_000));
    expectIndexed(explain);
    // The first branch streams; the union branches carry their own explain
    // and the final $sort only orders the per-project samples.
    expect(stageNames(explain)).toContain('$_internalBoundedSort');
    const union = ((explain.stages ?? []) as Document[]).find((stage) => '$unionWith' in stage);
    expect(JSON.stringify(union)).toContain('$_internalBoundedSort');
  });

  it('metadata key discovery stays on an index', async () => {
    expectIndexed(await explainAggregate('logs', discoverKeysPipeline({ ...logScope, sampleSize: 1000 })));
  });

  it('multi-project key discovery stays on an index', async () => {
    expectIndexed(await explainAggregate('logs', discoverKeysPipeline({ projectId: PROJECTS, ...WINDOW, sampleSize: 1000 })));
  });

  it('the session list stays on an index', async () => {
    expectIndexed(await explainAggregate('logs', listSessionsPipeline(logScope, 50, null)));
    expectIndexed(
      await explainAggregate('logs', listSessionsPipeline({ ...logScope, service: 'api' }, 50, { lastEvent: new Date(BASE + 24 * HOUR), sessionId: 'session-8' })),
    );
  });

  it('session presence stays on an index', async () => {
    const explain = await db().collection('logs').find(sessionMatch(logScope), { projection: { _id: 1 } }).limit(1).explain('queryPlanner');
    expectIndexed(explain);
  });

  it('operation stats use the spans project-time or service-time index', async () => {
    for (const strategy of ['native', 'buckets'] as const) {
      const all = expectIndexed(await explainAggregate('spans', operationStatsPipeline({ ...logScope, limit: 50 }, 'kinds', strategy)));
      expect(all).toMatch(/idx_span_time|idx_span_service_time|idx_span_operation_time/);
      const roots = expectIndexed(await explainAggregate('spans', operationStatsPipeline({ ...logScope, limit: 50 }, 'root', strategy)));
      expect(roots).toMatch(/idx_span_time|idx_span_service_time|idx_span_operation_time/);
      const service = expectIndexed(
        await explainAggregate('spans', operationStatsPipeline({ ...logScope, service: 'api', limit: 50 }, 'kinds', strategy)),
      );
      expect(service).toMatch(/idx_span_service_time|idx_span_service_status_time/);
    }
  });

  it('an operation-filtered latency histogram uses idx_span_operation_time', async () => {
    const text = expectIndexed(await explainAggregate('spans', latencyHistogramPipeline({ ...logScope, operation: 'GET /users' }, 'kinds')));
    expect(text).toContain('idx_span_operation_time');
  });

  it('the span list reads its page in index order, both ways and for any sort by start time', async () => {
    for (const projectId of [PROJECT, PROJECTS]) {
      const sorts = [{}, { sortBy: 'start_time', sortOrder: 'desc' }, { sortBy: 'start_time', sortOrder: 'asc' }] as const;
      for (const sort of sorts) {
        const explain = await db().collection('spans').find(buildSpanFilter({ projectId, ...WINDOW })).sort(spanSort(sort)).limit(10).explain('executionStats');
        const text = expectIndexed(explain);
        expect(text).toContain('idx_span_time_id');
        expect(text, 'no blocking sort of the window').not.toContain('"SORT"');
        expect((explain as Document).executionStats.totalDocsExamined).toBeLessThanOrEqual(10);
      }
    }
  });

  it('idx_span_time_id replaces the index an older version created', async () => {
    const spans = db().collection('spans');
    await spans.createIndex({ project_id: 1, time: -1 }, { name: 'idx_span_time' });
    await engine!.initialize();
    const names = (await spans.indexes()).map((i) => i.name);
    expect(names).toContain('idx_span_time_id');
    expect(names).not.toContain('idx_span_time');
  });

  it('a read of the span totals uses their index, and that of the spans for the rest', async () => {
    const hours = [{ from: new Date(BASE + HOUR), to: new Date(BASE + 10 * HOUR) }, { from: new Date(BASE + 12 * HOUR), to: new Date(BASE + 20 * HOUR) }];
    const raw = [
      { from: new Date(BASE), to: hours[0].from, toExclusive: true },
      { from: hours[0].to, to: hours[1].from, toExclusive: true },
      { from: hours[1].to, to: new Date(BASE + 21 * HOUR) },
    ];
    const { top } = spanAggregatePipeline(
      { projectId: PROJECT, from: raw[0].from, to: raw[2].to, serviceName: 'api', groupBy: [{ field: 'operation' }], orderBy: 'count', orderDirection: 'desc', limit: 10 },
      'quanta',
      totalsSource(hours, raw),
    );
    // The plan of an empty collection is EOF: one document is enough.
    await db().collection('span_totals').insertOne({ project_id: PROJECT, time: hours[0].from, service_name: 'api', n: 1 });
    expect(expectIndexed(await explainAggregate('span_totals', top))).toContain('idx_totals_read');
    const rest = (top.find((s) => s.$unionWith)!.$unionWith as { pipeline: Document[] }).pipeline;
    expect(expectIndexed(await explainAggregate('spans', rest))).not.toContain('"SORT"');
  });

  it('the self check of the span totals reads the index alone, and the projects skip through it', async () => {
    const check = [
      { $match: { project_id: { $in: PROJECTS }, time: { $gte: new Date(BASE), $lt: new Date(BASE + HOUR) } } },
      { $group: { _id: '$project_id', n: { $sum: 1 }, t: { $sum: { $subtract: ['$time', new Date(BASE)] } } } },
    ];
    const explain = await db().collection('spans').aggregate(check, { hint: SPAN_TIME_INDEX }).explain('executionStats');
    expect(JSON.stringify(winningPlans(explain))).not.toContain('"FETCH"');
    const distinct = await db().command({ explain: { distinct: 'spans', key: 'project_id' }, verbosity: 'queryPlanner' });
    expect(JSON.stringify(winningPlans(distinct))).toContain('DISTINCT_SCAN');
  });

  it('the trace operation match probes spans through idx_span_operation_time', async () => {
    const params: TraceQueryParams = { ...logScope, operation: 'POST /orders' };
    const text = expectIndexed(await explainAggregate('spans', traceMatchPipeline(params, traceSort(params), 0, 50)));
    expect(text).toContain('idx_span_operation_time');
  });

  it('the trace attribute match stays on the spans project-time index', async () => {
    const params: TraceQueryParams = { ...logScope, attributeFilters: [{ key: 'http.route', op: 'equals', value: '/r/3', include_missing: false }] };
    expectIndexed(await explainAggregate('spans', traceMatchPipeline(params, traceSort(params), 0, 50)));
  });

  it('equality on an attribute reads the matching spans only, over several days', async () => {
    const i = 250;
    const range = { projectId: PROJECTS[Math.floor(i / 5) % 2], from: new Date(BASE), to: new Date(BASE + 48 * HOUR) };
    const attributeFilters: MetadataFilter[] = [{ key: 'request.id', op: 'equals', value: `req-${i}`, include_missing: false }];
    const filter = buildSpanFilter({ ...range, attributeFilters });
    const explain = await db().collection('spans').find(filter).explain('executionStats');
    expect(expectIndexed(explain)).toContain('idx_span_attributes');
    expect(explain.executionStats.nReturned).toBe(1);
    expect(explain.executionStats.totalDocsExamined).toBe(1);
    const traces = await explainAggregate('spans', traceMatchPipeline({ ...range, attributeFilters }, { start_time: -1 }, 0, 50));
    expect(expectIndexed(traces)).toContain('idx_span_attributes');
  });

  it('spans stored without tokens are found by range through the same index', async () => {
    const projectId = '00000000-0000-4000-8000-0000000a1a09';
    const old = (day: number) => ({
      project_id: projectId, time: new Date(BASE + day * 24 * HOUR), start_time: new Date(BASE + day * 24 * HOUR), end_time: new Date(BASE + day * 24 * HOUR),
      span_id: `old-${day}`, trace_id: `old-${day}`, service_name: 'api', operation_name: 'op', duration_ms: 1, attributes: { 'request.id': 'same' },
    });
    await db().collection('spans').insertMany(Array.from({ length: 40 }, (_, day) => old(day)));
    const params = {
      projectId, from: new Date(BASE + 10 * 24 * HOUR), to: new Date(BASE + 12 * 24 * HOUR),
      attributeFilters: [{ key: 'request.id', op: 'equals', value: 'same', include_missing: false }] as MetadataFilter[],
    };
    expect((await engine!.querySpans(params)).spans.map((s) => s.spanId)).toEqual(['old-10', 'old-11', 'old-12']);
    const explain = await db().collection('spans').find(buildSpanFilter(params)).hint('idx_span_attributes').explain('executionStats');
    expect(explain.executionStats.totalDocsExamined).toBe(3);
  });

  it('a start on a collection with data does not wait for the attribute index', async () => {
    const name = `${PLANS_DATABASE}_start`;
    const own = raw!.db(name);
    await own.dropDatabase();
    const starting = new MongoDBEngine({ ...CONFIG, database: name });
    try {
      await own.collection('spans').insertOne({ project_id: PROJECT, time: new Date(BASE), span_id: 'old' });
      await starting.connect();
      const createIndex = vi.spyOn(Collection.prototype, 'createIndex').mockImplementation(function (this: Collection, _spec, options) {
        // The build of this index never ends; the others are done at once.
        return options?.name === 'idx_span_attributes' ? new Promise<string>(() => undefined) : Promise.resolve('');
      });
      try {
        await starting.initialize();
        expect(createIndex.mock.calls.some(([, options]) => options?.name === 'idx_span_attributes')).toBe(true);
      } finally {
        createIndex.mockRestore();
      }
    } finally {
      await starting.disconnect();
      await own.dropDatabase();
    }
  });

  it('the span list reads a rare value through the attribute index and a common one as before the tokens', async () => {
    const projectId = '00000000-0000-4000-8000-0000000a1a0c';
    const spans = Array.from({ length: ATTRIBUTE_TOKENS_RARE + 100 }, (_, i): SpanRecord => {
      const time = new Date(BASE + i * 1000);
      return {
        time, startTime: time, endTime: time, durationMs: i % 300, spanId: `c-${i}`, traceId: `c-${i}`, projectId,
        serviceName: 'api', operationName: 'op', attributes: { status: i % 1000 === 7 ? 'rare' : 'common' },
      };
    });
    expect((await engine!.ingestSpans(spans)).failed).toBe(0);
    const find = vi.spyOn(Collection.prototype, 'find');
    try {
      for (const [value, sortBy, hinted] of [['rare', 'duration', true], ['common', 'duration', false], ['rare', undefined, true], ['common', undefined, false]] as const) {
        find.mockClear();
        const params = { projectId, from: new Date(BASE), to: new Date(BASE + 3 * 24 * HOUR), limit: 10, sortBy, sortOrder: 'desc' as const,
          attributeFilters: [{ key: 'status', op: 'equals', value, include_missing: false }] as MetadataFilter[] };
        const { total } = await engine!.querySpans(params);
        expect(total).toBe(spans.filter((s) => s.attributes!.status === value).length);
        const [filter, options] = find.mock.calls[0] as [Document, Document];
        expect(options.hint, `${value} ${sortBy}`).toBe(hinted ? 'idx_span_attributes' : undefined);
        expect(JSON.stringify(filter).includes('attribute_tokens'), `${value} ${sortBy}`).toBe(hinted);
      }
    } finally {
      find.mockRestore();
    }
  });
});
