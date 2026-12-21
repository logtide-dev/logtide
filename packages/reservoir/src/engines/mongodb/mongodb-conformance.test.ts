// ============================================================================
// MongoDB conformance: the F3 suite against a real server, plus MongoDB
// specific integration cases
// ============================================================================
// Needs the reservoir test containers (`docker compose -f
// packages/reservoir/docker-compose.test.yml up -d`, MongoDB 7 on 27017).
// The engine runs with default options, so MongoDB 7 creates a time-series
// `logs` collection exactly like production (no text index there).
//
//   RESERVOIR_CONFORMANCE_REQUIRED=1 npx vitest run src/engines/mongodb/mongodb-conformance.test.ts
//
// The suite database (default `ux16_rmg`, override with RESERVOIR_MG_DATABASE)
// is dropped before the run and after it. The MongoDB specific cases use a
// second database, `<database>_specifics`, and seed their own rows.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MongoClient } from 'mongodb';
import { createConformanceReservoir, describeReservoirConformance, isConformanceRequired, resolveSubject } from '../../conformance/index.js';
import type { Reservoir } from '../../client.js';
import { LATENCY_HISTOGRAM_BOUNDS_MS } from '../../core/constants.js';
import { latencyBucketIndex } from '../../core/aggregation-helpers.js';
import { SPAN_BUCKET_GROUPS_CAP } from './apm-queries.js';
import { MongoDBEngine } from './mongodb-engine.js';
import type { LogRecord, MetadataFilter, QueryParams, SpanKind, SpanRecord, StorageConfig, TextQuery } from '../../core/types.js';

const MG_TEST_CONFIG: StorageConfig = {
  host: 'localhost',
  port: 27017,
  database: process.env.RESERVOIR_MG_DATABASE ?? 'ux16_rmg',
  username: '',
  password: '',
};

const SERVER_URL = `mongodb://${MG_TEST_CONFIG.host}:${MG_TEST_CONFIG.port}/`;
const SUITE_DATABASE = MG_TEST_CONFIG.database;
const SPECIFICS_DATABASE = `${MG_TEST_CONFIG.database}_specifics`;

const envFor = (database: string): NodeJS.ProcessEnv => ({ ...process.env, RESERVOIR_MONGODB_URL: `${SERVER_URL}${database}` });

async function dropDatabases(...names: string[]): Promise<void> {
  const client = new MongoClient(SERVER_URL, { serverSelectionTimeoutMS: 3000 });
  try {
    await client.connect();
    for (const name of names) await client.db(name).dropDatabase();
  } catch {
    // Unreachable server: the suites already reported it (skip or failure).
  } finally {
    await client.close().catch(() => undefined);
  }
}

describeReservoirConformance('mongodb', { create: () => createConformanceReservoir('mongodb', envFor(SUITE_DATABASE)) });

afterAll(async () => {
  await dropDatabases(SUITE_DATABASE, SPECIFICS_DATABASE);
});

// ----------------------------------------------------------------------------
// MongoDB specific integration cases (own database, own rows per describe)
// ----------------------------------------------------------------------------

const SPEC_PROJECT = '00000000-0000-4000-8000-00000000d0a1';
const SPEC_BASE = Date.UTC(2026, 1, 2, 9, 0, 0);
const SPEC_WINDOW = { from: new Date(SPEC_BASE - 60_000), to: new Date(SPEC_BASE + 3_600_000) };

interface SpecLog {
  message: string;
  metadata?: Record<string, unknown>;
  /** Seconds after SPEC_BASE; default the row index. */
  at?: number;
  service?: string;
  level?: LogRecord['level'];
  sessionId?: string;
}

let specifics: Reservoir | null = null;
let raw: MongoClient | null = null;

function subject(): Reservoir {
  if (!specifics) throw new Error('MongoDB specifics reservoir is not available');
  return specifics;
}

/** Empties the specifics collections, then ingests `rows` one second apart. */
async function seedLogs(rows: SpecLog[]): Promise<void> {
  if (!specifics || !raw) return;
  const db = raw.db(SPECIFICS_DATABASE);
  for (const name of ['logs', 'spans', 'traces']) await db.collection(name).deleteMany({});
  const records: LogRecord[] = rows.map((row, i) => ({
    time: new Date(SPEC_BASE + (row.at ?? i) * 1000),
    projectId: SPEC_PROJECT,
    service: row.service ?? 'spec',
    level: row.level ?? 'info',
    message: row.message,
    metadata: structuredClone(row.metadata ?? {}),
    ...(row.sessionId !== undefined ? { sessionId: row.sessionId } : {}),
  }));
  const result = await subject().ingest(records);
  if (result.failed > 0) throw new Error(`Seeding MongoDB specifics failed: ${JSON.stringify(result.errors ?? [])}`);
}

interface SpecSpan {
  id: string;
  durationMs: number;
  operation?: string;
  service?: string;
  kind?: SpanKind;
  parent?: string;
  trace?: string;
  status?: SpanRecord['statusCode'];
  attributes?: Record<string, unknown>;
  resourceAttributes?: Record<string, unknown>;
  weight?: number;
}

/** Empties the specifics collections, then ingests `rows` as spans one second apart (span id = row id). */
async function seedSpans(rows: SpecSpan[]): Promise<void> {
  if (!specifics || !raw) return;
  const db = raw.db(SPECIFICS_DATABASE);
  for (const name of ['logs', 'spans', 'traces']) await db.collection(name).deleteMany({});
  const spans: SpanRecord[] = rows.map((row, i) => {
    const start = new Date(SPEC_BASE + i * 1000);
    return {
      time: start,
      spanId: row.id,
      traceId: row.trace ?? `trace-${row.id}`,
      ...(row.parent !== undefined ? { parentSpanId: row.parent } : {}),
      projectId: SPEC_PROJECT,
      serviceName: row.service ?? 'spec',
      operationName: row.operation ?? 'op',
      startTime: start,
      endTime: new Date(start.getTime() + row.durationMs),
      durationMs: row.durationMs,
      ...(row.kind !== undefined ? { kind: row.kind } : {}),
      statusCode: row.status ?? 'OK',
      attributes: structuredClone(row.attributes ?? {}),
      ...(row.resourceAttributes !== undefined ? { resourceAttributes: structuredClone(row.resourceAttributes) } : {}),
      ...(row.weight !== undefined ? { sampleWeight: row.weight } : {}),
    };
  });
  await subject().ingestSpans(spans);
}

/** Messages of the matching specifics logs, sorted. */
async function messagesFor(params: Partial<QueryParams>): Promise<string[]> {
  const result = await subject().query({ projectId: SPEC_PROJECT, ...SPEC_WINDOW, limit: 1000, ...params } as QueryParams);
  const { count } = await subject().count({ projectId: SPEC_PROJECT, ...SPEC_WINDOW, ...params });
  expect(count, 'count equals the number of returned logs').toBe(result.logs.length);
  return result.logs.map((l) => l.message).sort();
}

const word = (value: string): TextQuery => ({ all: [{ kind: 'word', value }], anyOf: [], none: [] });
const phrase = (value: string): TextQuery => ({ all: [{ kind: 'phrase', value }], anyOf: [], none: [] });

describe('mongodb specifics', () => {
  beforeAll(async () => {
    specifics = await resolveSubject('mongodb', () => createConformanceReservoir('mongodb', envFor(SPECIFICS_DATABASE)), isConformanceRequired());
    if (specifics) {
      raw = new MongoClient(SERVER_URL, { serverSelectionTimeoutMS: 3000 });
      await raw.connect();
    }
  }, 60_000);

  beforeEach(({ skip }) => {
    if (!specifics) skip();
  });

  afterAll(async () => {
    await specifics?.close();
    await raw?.close();
    specifics = null;
    raw = null;
  });

  describe('mongodb text specifics', () => {
    beforeAll(async () => {
      await seedLogs([
        { message: 'service down' },
        { message: 'GET https://api.timeout.com/v1 failed' },
        { message: 'read /var/log/timeout.log' },
        { message: 'user_id missing' },
        { message: 'user id missing' },
        { message: 'connection refused' },
        { message: 'install c++ (beta) now' },
        { message: 'Überweisung fehlgeschlagen' },
        { message: 'Überweisungen offen' },
        { message: 'sale 50%_off today' },
        { message: 'sale 50 off today' },
        { message: 'copied to C:\\temp\\out' },
      ]);
    });

    it('the logs collection is time-series and has no text index', async () => {
      const db = raw!.db(SPECIFICS_DATABASE);
      const [info] = await db.listCollections({ name: 'logs' }).toArray();
      expect(info.type).toBe('timeseries');
      const indexes = await db.collection('logs').indexes();
      expect(indexes.map((i) => i.name)).not.toContain('idx_message_text');
    });

    it('everyday tokens match like the other engines', async () => {
      expect(await messagesFor({ textQuery: word('down') })).toEqual(['service down']);
      expect(await messagesFor({ textQuery: word('timeout') })).toEqual(['GET https://api.timeout.com/v1 failed', 'read /var/log/timeout.log']);
      expect(await messagesFor({ textQuery: word('user_id') })).toEqual(['user_id missing']);
    });

    it('no stemming: a plural does not match the singular', async () => {
      expect(await messagesFor({ textQuery: word('connections') })).toEqual([]);
    });

    it('non-English words fold case and match whole tokens', async () => {
      expect(await messagesFor({ textQuery: word('überweisung') })).toEqual(['Überweisung fehlgeschlagen']);
    });

    it('phrase metacharacters match literally', async () => {
      expect(await messagesFor({ textQuery: phrase('c++ (beta)') })).toEqual(['install c++ (beta) now']);
      expect(await messagesFor({ textQuery: phrase('50%_off') })).toEqual(['sale 50%_off today']);
      expect(await messagesFor({ textQuery: phrase('C:\\temp') })).toEqual(['copied to C:\\temp\\out']);
      expect(await messagesFor({ textQuery: phrase('.*') })).toEqual([]);
    });

    it('legacy search requires every word (it used to match any)', async () => {
      expect(await messagesFor({ search: 'user missing' })).toEqual(['user id missing']);
      expect(await messagesFor({ search: 'c++ (beta)', searchMode: 'substring' })).toEqual(['install c++ (beta) now']);
    });

    it('an OR group applies on every cursor page', async () => {
      const textQuery: TextQuery = { all: [], anyOf: [[{ kind: 'word', value: 'timeout' }, { kind: 'word', value: 'refused' }]], none: [] };
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let pageNo = 0; pageNo < 10; pageNo++) {
        const page = await subject().query({ projectId: SPEC_PROJECT, ...SPEC_WINDOW, textQuery, limit: 1, cursor });
        seen.push(...page.logs.map((l) => l.message));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect(seen.sort()).toEqual(['GET https://api.timeout.com/v1 failed', 'connection refused', 'read /var/log/timeout.log']);
    });
  });

  describe('mongodb json specifics', () => {
    // A to F as in the plan (TS-4 Step 4), plus G (array, env prod) and H ($-prefixed key).
    const ALL = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
    const except = (...ids: string[]) => ALL.filter((id) => !ids.includes(id));
    const mf = (o: Omit<MetadataFilter, 'include_missing'> & { include_missing?: boolean }): MetadataFilter => o as MetadataFilter;
    const matching = (...filters: MetadataFilter[]) => messagesFor({ metadataFilters: filters });

    beforeAll(async () => {
      await seedLogs([
        { message: 'A', metadata: { 'http.status': 200 } },
        { message: 'B', metadata: { http: { status: 200 } } },
        { message: 'C', metadata: { 'http.status': 404, http: { status: 200 } } },
        { message: 'D', metadata: { status: 500, cached: true, env: 'prod' } },
        { message: 'E', metadata: { user: { id: 42 }, env: 'dev' } },
        { message: 'F', metadata: {} },
        { message: 'G', metadata: { tags: ['a', 'b'], env: 'prod', ratio: 1.5, big: 3_000_000_000 } },
        { message: 'H', metadata: { $kind: 'odd' } },
      ]);
    });

    it('literal dotted keys before nested paths', async () => {
      expect(await matching(mf({ key: 'http.status', op: 'equals', value: '200' }))).toEqual(['A', 'B']);
      expect(await matching(mf({ key: 'http.status', op: 'equals', value: '404' }))).toEqual(['C']);
    });

    it('nested numeric path', async () => {
      expect(await matching(mf({ key: 'user.id', op: 'equals', value: '42' }))).toEqual(['E']);
      expect(await matching(mf({ key: 'user.id', op: 'in', values: ['42', '43'] }))).toEqual(['E']);
      expect(await matching(mf({ key: 'user.id', op: 'exists' }))).toEqual(['E']);
      expect(await matching(mf({ key: 'user.id', op: 'contains', value: '4' }))).toEqual(['E']);
    });

    it('numbers and booleans match by text', async () => {
      expect(await matching(mf({ key: 'status', op: 'equals', value: '500' }))).toEqual(['D']);
      expect(await matching(mf({ key: 'cached', op: 'equals', value: 'true' }))).toEqual(['D']);
      expect(await matching(mf({ key: 'status', op: 'in', values: ['500', '501'] }))).toEqual(['D']);
      expect(await matching(mf({ key: 'status', op: 'contains', value: '50' }))).toEqual(['D']);
      expect(await matching(mf({ key: 'ratio', op: 'equals', value: '1.5' }))).toEqual(['G']);
      expect(await matching(mf({ key: 'big', op: 'equals', value: '3000000000' }))).toEqual(['G']);
      expect(await matching(mf({ key: 'status', op: 'equals', value: '0500' }))).toEqual([]);
    });

    it('negated clauses keep logs without the key', async () => {
      expect(await matching(mf({ key: 'env', op: 'not_equals', value: 'prod', include_missing: true }))).toEqual(['A', 'B', 'C', 'E', 'F', 'H']);
      expect(await matching(mf({ key: 'env', op: 'not_in', values: ['prod', 'dev'], include_missing: true }))).toEqual(['A', 'B', 'C', 'F', 'H']);
      expect(await matching(mf({ key: 'user.id', op: 'not_equals', value: '42', include_missing: true }))).toEqual(except('E'));
      expect(await matching(mf({ key: 'env', op: 'not_exists' }))).toEqual(['A', 'B', 'C', 'F', 'H']);
      expect(await matching(mf({ key: 'http.status', op: 'not_exists' }))).toEqual(except('A', 'B', 'C'));
    });

    it('include_missing false requires the key to resolve', async () => {
      expect(await matching(mf({ key: 'env', op: 'not_equals', value: 'prod', include_missing: false }))).toEqual(['E']);
      expect(await matching(mf({ key: 'user.id', op: 'not_equals', value: '7', include_missing: false }))).toEqual(['E']);
    });

    it('arrays never equal a scalar and have no text', async () => {
      expect(await matching(mf({ key: 'tags', op: 'equals', value: 'a' }))).toEqual([]);
      expect(await matching(mf({ key: 'tags', op: 'in', values: ['a', 'b'] }))).toEqual([]);
      expect(await matching(mf({ key: 'tags', op: 'contains', value: 'a' }))).toEqual([]);
      expect(await matching(mf({ key: 'tags', op: 'exists' }))).toEqual(['G']);
      expect(await matching(mf({ key: 'tags', op: 'not_equals', value: 'a', include_missing: true }))).toEqual(ALL);
    });

    it('a $-prefixed key matches its literal value', async () => {
      expect(await matching(mf({ key: '$kind', op: 'equals', value: 'odd' }))).toEqual(['H']);
      expect(await matching(mf({ key: '$kind', op: 'not_equals', value: 'odd', include_missing: true }))).toEqual(except('H'));
    });

    describe('facets', () => {
      beforeAll(async () => {
        await seedLogs([
          { message: 'n', metadata: { code: 500, hostname: 'h1' } },
          { message: 's', metadata: { code: '500', hostname: 'h1' } },
          { message: 'o', metadata: { code: { a: 1 }, hostname: 42 } },
          { message: 'b', metadata: { ok: true, 'http.method': 'GET', http: { method: 'POST' } } },
          { message: 'e', metadata: { code: '', ok: false, http: { method: 'PUT' } } },
        ]);
      });

      it('numeric and boolean metadata facet as text, objects excluded', async () => {
        const { facets } = await subject().facets({
          projectId: SPEC_PROJECT,
          ...SPEC_WINDOW,
          fields: [{ metadata: 'code' }, { metadata: 'ok' }, { metadata: 'http.method' }, { builtin: 'hostname' }],
        });
        expect(facets).toEqual([
          { field: 'metadata.code', values: [{ value: '500', count: 2 }], otherCount: 0 },
          { field: 'metadata.ok', values: [{ value: 'false', count: 1 }, { value: 'true', count: 1 }], otherCount: 0 },
          { field: 'metadata.http.method', values: [{ value: 'GET', count: 1 }, { value: 'PUT', count: 1 }], otherCount: 0 },
          { field: 'hostname', values: [{ value: 'h1', count: 2 }], otherCount: 0 },
        ]);
      });

      it('a limit keeps the top values and counts the rest', async () => {
        const { facets } = await subject().facets({ projectId: SPEC_PROJECT, ...SPEC_WINDOW, fields: [{ metadata: 'ok' }], limit: 1 });
        expect(facets).toEqual([{ field: 'metadata.ok', values: [{ value: 'false', count: 1 }], otherCount: 1 }]);
      });
    });
  });

  describe('mongodb metadata keys specifics', () => {
    beforeAll(async () => {
      // Oldest first: seedLogs spaces the rows one second apart.
      await seedLogs([
        { message: 't1', metadata: { a: 1, http: { method: 'GET', 'x.y': 1 } } },
        { message: 't2', metadata: { a: 2, old: true } },
        { message: 't3', metadata: { a: 3, b: null } },
      ]);
    });

    const keys = async (sampleSize: number) =>
      (await subject().discoverMetadataKeys({ projectId: SPEC_PROJECT, ...SPEC_WINDOW, sampleSize })).map((k) => `${k.key} ${k.occurrences}`);

    it('the sample is the newest logs', async () => {
      expect(await keys(2)).toEqual(['a 2', 'b 1', 'old 1']);
    });

    it('object values expand one level, other values count as themselves', async () => {
      expect(await keys(3)).toEqual(['a 3', 'b 1', 'http.method 1', 'http.x.y 1', 'old 1']);
    });
  });

  describe('mongodb span specifics', () => {
    beforeAll(async () => {
      await seedSpans([
        { id: 's1', durationMs: 10, operation: 'GET /a', attributes: { 'http.route': '/a' }, resourceAttributes: { service: { version: '1.2' } } },
        { id: 's2', durationMs: 30, operation: 'GET /a', attributes: { 'http.route': '/a' }, resourceAttributes: { 'service.version': '2.0' } },
        { id: 's3', durationMs: 30, operation: 'GET /b', attributes: { resource: { service: { version: '1.2' } } } },
      ]);
    });

    const spanIds = async (params: Partial<Parameters<Reservoir['querySpans']>[0]>) =>
      (await subject().querySpans({ projectId: SPEC_PROJECT, ...SPEC_WINDOW, limit: 100, ...params })).spans.map((s) => s.spanId);

    it('resource-prefixed keys filter resource attributes, literal keys first', async () => {
      const version = (value: string): MetadataFilter => ({ key: 'resource.service.version', op: 'equals', value, include_missing: false });
      expect(await spanIds({ attributeFilters: [version('1.2')] })).toEqual(['s1']);
      expect(await spanIds({ attributeFilters: [version('2.0')] })).toEqual(['s2']);
    });

    it('operationName filters a list and duration ties break by span id', async () => {
      expect(await spanIds({ operationName: ['GET /a', 'GET /b'], sortBy: 'duration', sortOrder: 'desc' })).toEqual(['s2', 's3', 's1']);
      expect(await spanIds({ operationName: 'GET /b' })).toEqual(['s3']);
    });
  });

  describe('mongodb apm specifics', () => {
    const names = async () =>
      (await subject().getOperationStats({ projectId: SPEC_PROJECT, ...SPEC_WINDOW })).map((r) => `${r.operation} ${r.count}`);

    it('falls back to root spans only when no entry span is in scope', async () => {
      await seedSpans([
        { id: 'r1', durationMs: 10, operation: 'root op' },
        { id: 'c1', durationMs: 5, operation: 'child op', parent: 'r1', trace: 'trace-r1' },
      ]);
      expect(await names()).toEqual(['root op 1']);
      await seedSpans([
        { id: 'r1', durationMs: 10, operation: 'root op' },
        { id: 'i1', durationMs: 5, operation: 'internal op', kind: 'INTERNAL' },
      ]);
      expect(await names()).toEqual(['internal op 1', 'root op 1']);
      await seedSpans([
        { id: 'r1', durationMs: 10, operation: 'root op' },
        { id: 's1', durationMs: 5, operation: 'server op', kind: 'SERVER', parent: 'r1', trace: 'trace-r1' },
      ]);
      expect(await names()).toEqual(['server op 1']);
    });

    it('latency buckets are upper-inclusive with one overflow bucket', async () => {
      await seedSpans([0, 1, 59_999, 60_000, 120_000].map((d, i) => ({ id: `l${i}`, durationMs: d, kind: 'SERVER' as const })));
      const { bounds, counts } = await subject().getLatencyHistogram({ projectId: SPEC_PROJECT, ...SPEC_WINDOW });
      expect(bounds).toEqual([...LATENCY_HISTOGRAM_BOUNDS_MS]);
      expect(counts).toHaveLength(17);
      expect(counts[0]).toBe(2);
      expect(counts[15]).toBe(2);
      expect(counts[16]).toBe(1);
      expect(counts.reduce((a, b) => a + b, 0)).toBe(5);
    });

    it('buckets strategy returns ordered stats close to the native ones', async () => {
      const rows: SpecSpan[] = [];
      for (let d = 1; d <= 200; d++) rows.push({ id: `a${d}`, durationMs: d, operation: 'GET /a', kind: 'SERVER', status: d > 190 ? 'ERROR' : 'OK' });
      for (let k = 1; k <= 10; k++) rows.push({ id: `b${k}`, durationMs: 100 * k, operation: 'POST /b', kind: 'SERVER' });
      rows.push({ id: 'c1', durationMs: 5, operation: 'GET /c', kind: 'SERVER' });
      rows.push({ id: 'd1', durationMs: 10, operation: 'GET /d', kind: 'SERVER', weight: 4, status: 'ERROR' });
      rows.push({ id: 'd2', durationMs: 20, operation: 'GET /d', kind: 'SERVER' });
      await seedSpans(rows);

      const params = { projectId: SPEC_PROJECT, ...SPEC_WINDOW };
      const native = await subject().getOperationStats(params);
      const engine = new MongoDBEngine({ ...MG_TEST_CONFIG, database: SPECIFICS_DATABASE }, { percentileStrategy: 'buckets', skipInitialize: true });
      await engine.connect();
      try {
        const buckets = await engine.getOperationStats(params);
        expect(buckets.map((r) => [r.operation, r.count, r.errorCount])).toEqual([
          ['GET /a', 200, 10],
          ['POST /b', 10, 0],
          ['GET /d', 5, 4],
          ['GET /c', 1, 0],
        ]);
        expect(buckets.map((r) => [r.estimated, r.avgMs])).toEqual(native.map((r) => [r.estimated, r.avgMs]));
        expect(buckets[2]).toMatchObject({ estimated: true, avgMs: 12 });
        expect(buckets.map((r) => r.operation)).toEqual(native.map((r) => r.operation));
        buckets.forEach((r, i) => {
          const n = native[i];
          expect(Math.abs(r.avgMs - n.avgMs)).toBeLessThanOrEqual(0.01);
          expect(r.p50Ms <= r.p95Ms && r.p95Ms <= r.p99Ms, `${r.operation} ordered percentiles`).toBe(true);
          for (const key of ['p50Ms', 'p95Ms', 'p99Ms'] as const) {
            const gap = Math.abs(latencyBucketIndex(r[key]) - latencyBucketIndex(n[key]));
            expect(gap, `${r.operation} ${key} ${r[key]} vs native ${n[key]}`).toBeLessThanOrEqual(1);
          }
        });
        expect(buckets[3]).toMatchObject({ p50Ms: 5, p95Ms: 5, p99Ms: 5 });
      } finally {
        await engine.disconnect();
      }
    });

    it('aggregateSpans with the buckets strategy gives the native groups, order and totals', async () => {
      const rows: SpecSpan[] = [];
      for (let d = 1; d <= 60; d++) {
        rows.push({ id: `g${d}`, durationMs: d * 7, operation: d % 3 === 0 ? 'GET /x' : 'GET /y', status: d % 10 === 0 ? 'ERROR' : 'OK', attributes: d % 4 === 0 ? {} : { tier: d % 2 === 0 ? 'gold' : 'silver' }, ...(d % 5 === 0 ? { weight: d % 10 === 0 ? 4 : 2.5 } : {}) });
      }
      await seedSpans(rows);
      // Documents from before 1.9.0 have no weight field at all.
      await raw!.db(SPECIFICS_DATABASE).collection('spans').updateMany({ sample_weight: null }, { $unset: { sample_weight: '' } });
      const engine = new MongoDBEngine({ ...MG_TEST_CONFIG, database: SPECIFICS_DATABASE }, { percentileStrategy: 'buckets', skipInitialize: true });
      await engine.connect();
      try {
        for (const orderBy of ['count', 'errorCount', 'errorRate', 'avgMs', 'sumMs'] as const) {
          const params = {
            projectId: SPEC_PROJECT, ...SPEC_WINDOW, groupBy: [{ attribute: 'tier' }, { field: 'operation' as const }], orderBy, limit: 4, bucketSeconds: 60,
          };
          const native = await subject().aggregateSpans(params);
          const buckets = await engine.aggregateSpans(params);
          const shape = (r: typeof native) => r.groups.map((g) => [
            g.values, g.count, g.stored, g.estimated, g.errorCount, g.sumMs, g.series!.map((p) => [p.time.toISOString(), p.count, p.stored, p.errorCount, p.avgMs.toFixed(6)]),
          ]);
          expect(shape(buckets), orderBy).toEqual(shape(native));
          expect(buckets.totalGroups).toBe(native.totalGroups);
          expect(buckets.percentiles).toBe('approximate');
          expect([buckets.estimated, native.estimated]).toEqual([true, true]);
          expect(native.groups.reduce((sum, g) => sum + g.stored, 0)).toBeLessThan(native.groups.reduce((sum, g) => sum + g.count, 0));
          buckets.groups.forEach((g, i) => {
            expect(Math.abs(g.avgMs - native.groups[i].avgMs)).toBeLessThanOrEqual(0.01);
            for (const key of ['p50Ms', 'p95Ms', 'p99Ms'] as const) {
              expect(Math.abs(latencyBucketIndex(g[key]) - latencyBucketIndex(native.groups[i][key]))).toBeLessThanOrEqual(1);
            }
          });
        }
        // Ordered by a percentile every group comes from the latency buckets.
        const byP95 = { projectId: SPEC_PROJECT, ...SPEC_WINDOW, groupBy: [{ field: 'operation' as const }], orderBy: 'p95Ms' as const };
        const numbers = (r: Awaited<ReturnType<typeof engine.aggregateSpans>>) =>
          r.groups.map((g) => [g.values[0], g.count, g.stored, g.estimated, g.errorCount, g.sumMs]).sort();
        expect(numbers(await engine.aggregateSpans(byP95))).toEqual(numbers(await subject().aggregateSpans(byP95)));

        // Direction, stored minimum and pinned groups mean the same with either strategy.
        for (const orderBy of ['sumMs', 'p95Ms'] as const) {
          const order = async (extra: object) => {
            const params = { projectId: SPEC_PROJECT, ...SPEC_WINDOW, groupBy: [{ attribute: 'tier' }], orderBy, ...extra };
            const [b, n] = [await engine.aggregateSpans(params), await subject().aggregateSpans(params)];
            // The approximate percentiles of the two strategies may order close groups differently.
            const seen = (r: typeof b) => (orderBy === 'p95Ms' ? r.groups.map((g) => String(g.values[0])).sort() : r.groups.map((g) => String(g.values[0])));
            expect([seen(b), b.totalGroups], orderBy).toEqual([seen(n), n.totalGroups]);
            return b.groups.map((g) => g.values[0]);
          };
          const desc = await order({});
          expect(desc).toHaveLength(3);
          expect(await order({ orderDirection: 'asc' })).toEqual([...desc].reverse());
          // 15 spans without a tier, 15 gold, 30 silver.
          expect(await order({ minStored: 16 })).toEqual(['silver']);
          expect((await order({ onlyGroups: [[null], ['gold']] })).sort()).toEqual([null, 'gold'].sort());
        }
      } finally {
        await engine.disconnect();
      }
    });

    it('aggregateSpans with the buckets strategy reads a bounded number of rows, or refuses', async () => {
      const groups = SPAN_BUCKET_GROUPS_CAP + 1;
      await seedSpans(Array.from({ length: groups }, (_, i) => ({ id: `c${i}`, durationMs: 5, attributes: { req: `r${String(i).padStart(5, '0')}` } })));
      const engine = new MongoDBEngine({ ...MG_TEST_CONFIG, database: SPECIFICS_DATABASE }, { percentileStrategy: 'buckets', skipInitialize: true });
      await engine.connect();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const col = (engine as any).spansCol();
      const read: number[] = [];
      const aggregate = col.aggregate.bind(col);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (engine as any).spansCol = () => Object.assign(Object.create(col), {
        aggregate: (...args: unknown[]) => ({
          toArray: async () => {
            const rows = await aggregate(...args).toArray();
            read.push(rows.length);
            return rows;
          },
        }),
      });
      try {
        const params = {
          projectId: SPEC_PROJECT, from: SPEC_WINDOW.from, to: new Date(SPEC_BASE + groups * 1000), groupBy: [{ attribute: 'req' }], limit: 20,
        };
        const byCount = await engine.aggregateSpans({ ...params, orderBy: 'count' });
        expect(byCount.totalGroups).toBe(groups);
        expect(byCount.groups.map((g) => g.values[0])).toEqual(Array.from({ length: 20 }, (_, i) => `r${String(i).padStart(5, '0')}`));
        expect(byCount.groups[0]).toMatchObject({ count: 1, p50Ms: 5, p95Ms: 5, p99Ms: 5 });
        expect(Math.max(...read), 'rows read by one query').toBeLessThanOrEqual(20);

        await expect(engine.aggregateSpans({ ...params, orderBy: 'p95Ms' })).rejects.toThrow(RangeError);
        // One group less fits the cap.
        const fits = await engine.aggregateSpans({ ...params, orderBy: 'p95Ms', to: new Date(SPEC_BASE + (groups - 2) * 1000) });
        expect(fits.totalGroups).toBe(SPAN_BUCKET_GROUPS_CAP);
        expect(fits.groups).toHaveLength(20);
      } finally {
        await engine.disconnect();
      }
    }, 60_000);

    // Not in the shared suites: ClickHouse clamps range bounds to the epoch (toDateTime64), so older spans are out of reach there.
    it('time buckets before 1970 start at or before their spans and traces', async () => {
      const old = Date.UTC(1969, 5, 1, 12, 0, 0);
      const projectId = '00000000-0000-4000-8000-0000000f1969';
      const offsets = [30_000, 0, 90_000];
      await subject().ingestSpans(offsets.map((ms, i): SpanRecord => ({
        time: new Date(old + ms), spanId: `old-${i}`, traceId: `old-${i}`, projectId, serviceName: 's', operationName: 'o',
        startTime: new Date(old + ms), endTime: new Date(old + ms + 3), durationMs: 3, kind: 'SERVER', statusCode: 'OK',
      })));
      await subject().upsertTraces(offsets.map((ms, i) => ({
        traceId: `old-${i}`, organizationId: projectId, projectId, serviceName: 's',
        startTime: new Date(old + ms), endTime: new Date(old + ms + 3), durationMs: 3, spanCount: 1, error: false,
      })));
      const params = { projectId, from: new Date(old - 60_000), to: new Date(old + 120_000), bucketSeconds: 60 };
      const expected = [[old, 2], [old + 60_000, 1]];
      expect((await subject().getSpanHeatmap(params)).cells.map((c) => [c.time.getTime(), c.count])).toEqual(expected);
      expect((await subject().aggregateSpans(params)).groups[0].series!.map((p) => [p.time.getTime(), p.count])).toEqual(expected);
      expect((await subject().getTraceVolume(params)).map((b) => [b.time.getTime(), b.total])).toEqual(expected);
    });
  });

  describe('mongodb session specifics', () => {
    beforeAll(async () => {
      await seedLogs([
        { message: 's1 a', at: 60, sessionId: 'sess-1' },
        { message: 's1 b', at: 120, sessionId: 'sess-1', service: 'web', level: 'error' },
        { message: 's1 c', at: 300, sessionId: 'sess-1' },
        { message: 's2 a', at: 200, sessionId: 'sess-2', level: 'critical' },
        { message: 's2 b', at: 300, sessionId: 'sess-2' },
        { message: 's3 a', at: 60, sessionId: 'sess-3', level: 'warn' },
        { message: 'empty id', at: 30, sessionId: '' },
        { message: 'no id', at: 40 },
      ]);
    });

    const sec = (n: number) => new Date(SPEC_BASE + n * 1000);
    const list = (params: Partial<Parameters<Reservoir['listSessions']>[0]> = {}) =>
      subject().listSessions({ projectId: SPEC_PROJECT, ...SPEC_WINDOW, limit: 10, ...params });

    it('pages by last event then session id with a cursor', async () => {
      const first = await list({ limit: 2 });
      expect(first.sessions).toEqual([
        { sessionId: 'sess-1', projectId: SPEC_PROJECT, service: 'spec', firstEvent: sec(60), lastEvent: sec(300), eventCount: 3, errorCount: 1 },
        { sessionId: 'sess-2', projectId: SPEC_PROJECT, service: 'spec', firstEvent: sec(200), lastEvent: sec(300), eventCount: 2, errorCount: 1 },
      ]);
      expect(typeof first.nextCursor).toBe('string');
      const second = await list({ limit: 2, cursor: first.nextCursor });
      expect(second).toEqual({
        sessions: [{ sessionId: 'sess-3', projectId: SPEC_PROJECT, service: 'spec', firstEvent: sec(60), lastEvent: sec(60), eventCount: 1, errorCount: 0 }],
      });
    });

    it('the service filter keeps only that service', async () => {
      expect((await list({ service: 'web' })).sessions).toEqual([
        { sessionId: 'sess-1', projectId: SPEC_PROJECT, service: 'web', firstEvent: sec(120), lastEvent: sec(120), eventCount: 1, errorCount: 1 },
      ]);
    });

    it('hasSessions ignores logs without a session id', async () => {
      expect(await subject().hasSessions({ projectId: SPEC_PROJECT, ...SPEC_WINDOW })).toBe(true);
      expect(await subject().hasSessions({ projectId: SPEC_PROJECT, from: sec(25), to: sec(45) })).toBe(false);
    });
  });

  describe('mongodb retention specifics', () => {
    it('dropOlderThan removes logs, spans and traces older than the cutoff only', async () => {
      await seedLogs([{ message: 'old', at: 0 }, { message: 'new', at: 600 }]);
      const span = (id: string, at: number): SpanRecord => ({
        time: new Date(SPEC_BASE + at * 1000),
        spanId: id,
        traceId: `trace-${id}`,
        projectId: SPEC_PROJECT,
        serviceName: 'spec',
        operationName: 'op',
        startTime: new Date(SPEC_BASE + at * 1000),
        endTime: new Date(SPEC_BASE + at * 1000 + 10),
        durationMs: 10,
      });
      await subject().ingestSpans([span('old', 0), span('new', 600)]);
      await subject().upsertTraces([
        { traceId: 'trace-old', projectId: SPEC_PROJECT, serviceName: 'spec', startTime: new Date(SPEC_BASE), endTime: new Date(SPEC_BASE + 10), durationMs: 10, spanCount: 1, error: false },
        { traceId: 'trace-new', projectId: SPEC_PROJECT, serviceName: 'spec', startTime: new Date(SPEC_BASE + 600_000), endTime: new Date(SPEC_BASE + 600_010), durationMs: 10, spanCount: 1, error: false },
      ]);

      await subject().dropOlderThan(new Date(SPEC_BASE + 300_000));

      expect(await messagesFor({})).toEqual(['new']);
      const { spans } = await subject().querySpans({ projectId: SPEC_PROJECT, ...SPEC_WINDOW, limit: 10 });
      expect(spans.map((s) => s.spanId)).toEqual(['new']);
      const traces = await raw!.db(SPECIFICS_DATABASE).collection('traces').find({}, { projection: { _id: 0, trace_id: 1 } }).toArray();
      expect(traces).toEqual([{ trace_id: 'trace-new' }]);
    });
  });
});
