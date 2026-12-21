import { describe, it, expect, vi } from 'vitest';
import type { ClickHouseClient } from '@clickhouse/client';
import {
  assembleFacets,
  assembleHistogram,
  translateDiscoverKeys,
  translateHasSessions,
  translateListSessions,
} from './log-analytics.js';
import { decodeSessionCursor } from '../../core/aggregation-helpers.js';
import { ClickHouseQueryTranslator } from './query-translator.js';
import { ClickHouseEngine } from './clickhouse-engine.js';
import { GLOBAL_SCOPE, type LogFacetField, type LogFacetsParams, type LogHistogramParams } from '../../core/types.js';

const at = (iso: string) => new Date(iso);
const ms = (iso: string) => String(at(iso).getTime());

function stubEngine(rows: Record<string, unknown>[] = [], later: Record<string, unknown>[] = []) {
  let calls = 0;
  const query = vi.fn(async (_args: unknown) => {
    const answer = calls++ === 0 ? rows : later;
    return { json: async () => answer };
  });
  const client = { query } as unknown as ClickHouseClient;
  const engine = new ClickHouseEngine(
    { host: 'localhost', port: 18123, database: 'unused', username: 'default', password: '' },
    { client, skipInitialize: true },
  );
  return { engine, query };
}

const base: LogHistogramParams = {
  projectId: '00000000-0000-0000-0000-000000000001',
  from: at('2026-01-01T10:00:00.000Z'),
  to: at('2026-01-01T10:15:00.000Z'),
  bucketSeconds: 300,
};

describe('clickhouse histogram', () => {
  it('zero-fills missing buckets and keeps only non-zero levels', () => {
    const result = assembleHistogram(base, [
      { bucket_ms: ms('2026-01-01T10:00:00.000Z'), level: 'info', n: '2' },
      { bucket_ms: ms('2026-01-01T10:00:00.000Z'), level: 'error', n: '1' },
      { bucket_ms: ms('2026-01-01T10:10:00.000Z'), level: 'warn', n: '4' },
      { bucket_ms: ms('2026-01-01T10:10:00.000Z'), level: 'debug', n: '0' },
    ]);
    expect(result.bucketSeconds).toBe(300);
    expect(result.buckets.map((b) => b.time.toISOString())).toEqual([
      '2026-01-01T10:00:00.000Z',
      '2026-01-01T10:05:00.000Z',
      '2026-01-01T10:10:00.000Z',
      '2026-01-01T10:15:00.000Z',
    ]);
    expect(result.buckets[0]).toMatchObject({ total: 3, byLevel: { info: 2, error: 1 } });
    expect(result.buckets[1]).toMatchObject({ total: 0, byLevel: {} });
    expect(result.buckets[2]).toMatchObject({ total: 4, byLevel: { warn: 4 } });
    expect(result.buckets[3]).toMatchObject({ total: 0, byLevel: {} });
  });

  it('aligns buckets to the unix epoch', () => {
    const result = assembleHistogram({ ...base, from: at('2026-01-01T10:07:30.000Z') }, []);
    expect(result.buckets[0].time.toISOString()).toBe('2026-01-01T10:05:00.000Z');
  });

  it('drops the bucket at an aligned exclusive end', () => {
    const result = assembleHistogram({ ...base, toExclusive: true }, []);
    expect(result.buckets.at(-1)?.time.toISOString()).toBe('2026-01-01T10:10:00.000Z');
    expect(result.buckets).toHaveLength(3);
  });

  it('rejects a bucket size that is not a positive integer before querying', async () => {
    const { engine, query } = stubEngine();
    await expect(engine.histogram({ ...base, bucketSeconds: 0 })).rejects.toBeInstanceOf(RangeError);
    await expect(engine.histogram({ ...base, bucketSeconds: 1.5 })).rejects.toBeInstanceOf(RangeError);
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects too many buckets with a readable message', async () => {
    const { engine, query } = stubEngine();
    const params = { ...base, from: new Date(0), to: new Date((1001 * 60 - 1) * 1000), bucketSeconds: 60 };
    await expect(engine.histogram(params)).rejects.toThrow(
      'A histogram can have at most 1,000 buckets (this range needs 1,001 buckets of 60 s)',
    );
    expect(query).not.toHaveBeenCalled();
  });

  it('histogram reuses the log filter', () => {
    const translator = new ClickHouseQueryTranslator('logs');
    const native = translator.translateHistogram({
      ...base,
      textQuery: { all: [{ kind: 'word', value: 'timeout' }], anyOf: [], none: [] },
      exclude: { service: ['worker'] },
    });
    const query = native.query as string;
    expect(query).toContain('intDiv(toUnixTimestamp64Milli(time), {p_bms:Int64}) * {p_bms:Int64} AS bucket_ms');
    expect(query).toContain(' PREWHERE project_id = {p_project_id:String} AND time >= {p_from:DateTime64(3)}');
    expect(query).toContain('lowerUTF8(message) LIKE {p_tq0:String}');
    expect(query).toContain('service NOT IN {p_ex_service:Array(String)}');
    expect(query).toContain('GROUP BY bucket_ms, level');
    expect((native.parameters as Record<string, unknown>[])[0].p_bms).toBe(300_000);
  });

  it('the engine maps grouped rows to zero-filled buckets', async () => {
    const { engine } = stubEngine([
      { bucket_ms: ms('2026-01-01T10:05:00.000Z'), level: 'error', n: '7' },
    ]);
    const result = await engine.histogram(base);
    expect(result.buckets.map((b) => b.total)).toEqual([0, 7, 0, 0]);
    expect(result.buckets[1].byLevel).toEqual({ error: 7 });
  });

  it('volume-only filters read whole minutes from the projection and the edges as logs, summed per bucket', async () => {
    const { engine, query } = stubEngine(
      [{ bucket_ms: ms('2026-01-01T10:05:00.000Z'), level: 'error', n: '7' }],
      [{ bucket_ms: ms('2026-01-01T10:15:00.000Z'), level: 'error', n: '2' }],
    );
    const result = await engine.histogram({ ...base, from: at('2026-01-01T10:00:30.000Z') });
    const sqls = query.mock.calls.map((c) => (c[0] as { query: string }).query);
    // Whole minutes [10:01, 10:15) through the projection keys only, then the
    // edge [10:00:30, 10:01) and the inclusive end instant 10:15 as logs.
    expect(sqls[0]).toContain('toStartOfMinute(time) >= {p_mfrom:DateTime64(3)} AND toStartOfMinute(time) < {p_mto:DateTime64(3)}');
    expect(sqls[0]).not.toMatch(/\btime >=|\btime <=|PREWHERE/);
    expect(sqls).toHaveLength(3);
    // The stub answers both edge queries with the same 10:15 row: 2 + 2.
    expect(result.buckets.map((b) => b.total)).toEqual([0, 7, 0, 4]);
  });

  it('any other filter keeps the single logs query', async () => {
    const { engine, query } = stubEngine();
    await engine.histogram({ ...base, hostname: 'web-1' });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('the engine derives the text query from legacy search', async () => {
    const { engine, query } = stubEngine();
    await engine.histogram({ ...base, search: 'timeout' });
    const args = query.mock.calls[0][0] as { query: string; query_params: Record<string, unknown> };
    expect(args.query).toContain('match(message, {p_tq1:String})');
    expect(args.query_params.p_tq0).toBe('%timeout%');
  });
});

const facetBase: LogFacetsParams = {
  projectId: '00000000-0000-0000-0000-000000000001',
  from: at('2026-01-01T10:00:00.000Z'),
  to: at('2026-01-01T11:00:00.000Z'),
  fields: [{ builtin: 'level' }],
};

function lastCall(query: ReturnType<typeof stubEngine>['query']) {
  return query.mock.calls.at(-1)![0] as { query: string; query_params: Record<string, unknown> };
}

describe('clickhouse facets', () => {
  it('limit defaults to 10 and clamps to 1..50', async () => {
    const { engine, query } = stubEngine();
    await engine.facets(facetBase);
    expect(lastCall(query).query_params.p_limit).toBe(10);
    await engine.facets({ ...facetBase, limit: 0 });
    expect(lastCall(query).query_params.p_limit).toBe(1);
    await engine.facets({ ...facetBase, limit: 99 });
    expect(lastCall(query).query_params.p_limit).toBe(50);
  });

  it('rejects more than 20 fields before querying', async () => {
    const { engine, query } = stubEngine();
    const fields: LogFacetField[] = Array.from({ length: 21 }, (_, i) => ({ metadata: `k${i}` }));
    await expect(engine.facets({ ...facetBase, fields })).rejects.toBeInstanceOf(RangeError);
    await expect(engine.facets({ ...facetBase, fields: [] })).rejects.toBeInstanceOf(RangeError);
    expect(query).not.toHaveBeenCalled();
  });

  it('otherCount is the field total minus returned counts', () => {
    const result = assembleFacets([{ builtin: 'service' }], [
      { f: 0, v: 'api', cnt: '4', total: '10' },
      { f: 0, v: 'auth', cnt: '3', total: '10' },
    ], 10);
    expect(result.facets).toEqual([
      { field: 'service', values: [{ value: 'api', count: 4 }, { value: 'auth', count: 3 }], otherCount: 3 },
    ]);
  });

  it('keeps request order and labels', () => {
    const result = assembleFacets([{ builtin: 'service' }, { metadata: 'region' }, { builtin: 'level' }], [
      { f: 2, v: 'error', cnt: '2', total: '2' },
      { f: 0, v: 'api', cnt: '1', total: '1' },
      { f: 1, v: 'eu', cnt: '1', total: '1' },
    ], 10);
    expect(result.facets.map((f) => f.field)).toEqual(['service', 'metadata.region', 'level']);
    expect(result.facets[2].values).toEqual([{ value: 'error', count: 2 }]);
  });

  it('a field without values returns an empty list', () => {
    const result = assembleFacets([{ builtin: 'level' }, { metadata: 'missing' }], [
      { f: 0, v: 'info', cnt: '1', total: '1' },
    ], 10);
    expect(result.facets[1]).toEqual({ field: 'metadata.missing', values: [], otherCount: 0 });
  });

  it('ties break in byte order and each field keeps its own top values', () => {
    const translator = new ClickHouseQueryTranslator('logs');
    const native = translator.translateFacets({ ...facetBase, fields: [{ builtin: 'hostname' }, { metadata: 'http.method' }] }, 5);
    const query = native.query as string;
    const params = (native.parameters as Record<string, unknown>[])[0];
    expect(query).toContain('sum(count()) OVER (PARTITION BY f) AS total');
    expect(query).toContain('ORDER BY f ASC, cnt DESC, v ASC LIMIT {p_limit:UInt32} BY f');
    expect(query).toContain('(0, toNullable(hostname))');
    expect(query).toContain('(1, multiIf(');
    expect(query).toContain('multiIf(JSONHas(metadata, {p_fk1:String}), JSONExtractRaw(metadata, {p_fk1:String})');
    expect(query).toContain("WHERE v IS NOT NULL AND v != ''");
    expect(params).toMatchObject({ p_limit: 5, p_fk1: 'http.method', p_fk1s0: 'http', p_fk1s1: 'method' });
  });

  it('facets reuse the log filter', () => {
    const translator = new ClickHouseQueryTranslator('logs');
    const native = translator.translateFacets({
      ...facetBase,
      textQuery: { all: [{ kind: 'phrase', value: 'refused' }], anyOf: [], none: [] },
      metadataFilters: [{ key: 'env', op: 'equals', value: 'prod', include_missing: false }],
    }, 10);
    const query = native.query as string;
    const params = (native.parameters as Record<string, unknown>[])[0];
    // The window is read in key order and capped before the filters apply.
    expect(query).toContain(
      'SELECT *, hostname FROM logs PREWHERE project_id = {p_fp0:String} AND time >= {p_from:DateTime64(3)} AND time <= {p_to:DateTime64(3)} ORDER BY time DESC, id DESC LIMIT {p_scan:UInt64}) WHERE ',
    );
    expect(query).toContain('lowerUTF8(message) LIKE {p_tq0:String}');
    expect(query).toContain('JSONExtractRaw(metadata, {p_mfk0:String})');
    expect(query).toContain('ORDER BY time DESC, id DESC LIMIT {p_sample:UInt64}');
    expect(params).toMatchObject({ p_scan: 2_000_000, p_sample: 20_000 });
  });

  it('facets read one capped branch per project and count the sample', () => {
    const translator = new ClickHouseQueryTranslator('logs');
    const native = translator.translateFacets({ ...facetBase, projectId: ['p1', 'p2'], fields: [{ builtin: 'level' }], scanLimit: 50, sampleSize: 7 }, 10);
    const query = native.query as string;
    const params = (native.parameters as Record<string, unknown>[])[0];
    expect(query).toContain('PREWHERE project_id = {p_fp0:String} AND');
    expect(query).toContain(' UNION ALL SELECT *, hostname FROM logs PREWHERE project_id = {p_fp1:String} AND');
    // The ordered scans address one project each (an IN list gives no key order).
    const keyScan = query.slice(query.indexOf('(time, id) IN ('));
    expect(keyScan).not.toContain('project_id IN');
    expect(query).toContain("(1, toNullable('1'))");
    expect(params).toMatchObject({ p_fp0: 'p1', p_fp1: 'p2', p_fps: ['p1', 'p2'], p_scan: 50, p_sample: 7 });
  });

  it('facets pick sample keys first, then read the facet columns for those keys only', () => {
    const translator = new ClickHouseQueryTranslator('logs');
    const native = translator.translateFacets(
      { ...facetBase, projectId: 'p1', level: 'error', fields: [{ builtin: 'level' }, { metadata: 'env' }] },
      10,
    );
    const query = native.query as string;
    expect(query).toContain(
      'FROM (SELECT level, service, hostname, metadata FROM logs PREWHERE project_id IN {p_fps:Array(String)} AND time >= ',
    );
    expect(query).toContain('AND (time, id) IN (SELECT time, id FROM (SELECT *, hostname FROM logs PREWHERE project_id = {p_fp0:String}');
    // Filters and the sample cap apply while picking keys.
    expect(query).toMatch(/\) WHERE level = \{[^}]+\} ORDER BY time DESC, id DESC LIMIT \{p_sample:UInt64\}\)\)/);
  });

  it('global facets read rows without a project condition', () => {
    const translator = new ClickHouseQueryTranslator('logs');
    const native = translator.translateFacets({ ...facetBase, projectId: GLOBAL_SCOPE, fields: [{ builtin: 'level' }] }, 10);
    const query = native.query as string;
    expect(query).not.toContain('project_id');
    expect(query).toContain('SELECT level, service, hostname, metadata FROM logs PREWHERE time >= ');
  });

  it('the engine maps rows to facets in request order', async () => {
    const { engine } = stubEngine([
      { f: 1, v: 'api', cnt: '3', total: '5' },
      { f: 0, v: 'error', cnt: '2', total: '2' },
    ]);
    const result = await engine.facets({ ...facetBase, fields: [{ builtin: 'level' }, { builtin: 'service' }], limit: 1 });
    expect(result.facets).toEqual([
      { field: 'level', values: [{ value: 'error', count: 2 }], otherCount: 0 },
      { field: 'service', values: [{ value: 'api', count: 3 }], otherCount: 2 },
    ]);
  });
});

describe('clickhouse metadata key discovery', () => {
  const discoverBase = {
    projectId: '00000000-0000-0000-0000-000000000001',
    from: at('2026-01-01T10:00:00.000Z'),
    to: at('2026-01-01T11:00:00.000Z'),
  };

  it('sample size defaults to 1000 and clamps to 1..5000', async () => {
    const { engine, query } = stubEngine();
    await engine.discoverMetadataKeys(discoverBase);
    expect(lastCall(query).query_params.p_n).toBe(1000);
    await engine.discoverMetadataKeys({ ...discoverBase, sampleSize: 9999 });
    expect(lastCall(query).query_params.p_n).toBe(5000);
    await engine.discoverMetadataKeys({ ...discoverBase, sampleSize: 0 });
    expect(lastCall(query).query_params.p_n).toBe(1);
  });

  it('sql reads the newest logs of the listed projects first', () => {
    const native = translateDiscoverKeys({ ...discoverBase, projectId: ['p1', 'p2'], sampleSize: 10 });
    const query = native.query as string;
    const params = (native.parameters as Record<string, unknown>[])[0];
    // One equality branch per project, so each reads the key in order and stops at p_n.
    for (const i of [0, 1]) {
      expect(query).toContain(
        `FROM logs PREWHERE project_id = {p_pid${i}:String} AND time >= {p_from:DateTime64(3)} AND time <= {p_to:DateTime64(3)} ORDER BY time DESC LIMIT {p_n:UInt32}`,
      );
    }
    expect(query).not.toContain('project_id IN');
    expect(query).toContain(' UNION ALL ');
    expect(query).toContain('ORDER BY occurrences DESC, key ASC LIMIT 500');
    expect(params).toMatchObject({ p_pid0: 'p1', p_pid1: 'p2', p_n: 10 });
  });

  it('objects expand one level, children with a dot in their name included', () => {
    const query = translateDiscoverKeys({ ...discoverBase, sampleSize: 10 }).query as string;
    expect(query).toContain("if(JSONType(kv.2) = 'Object'");
    expect(query).toContain("arrayMap(c -> concat(kv.1, '.', c), JSONExtractKeys(kv.2))");
    expect(query).not.toContain('arrayFilter');
    expect(query).toContain('arrayDistinct(');
  });

  it('the engine maps rows to key occurrences', async () => {
    const { engine } = stubEngine([
      { key: 'env', occurrences: '3' },
      { key: 'http.method', occurrences: '1' },
    ]);
    expect(await engine.discoverMetadataKeys(discoverBase)).toEqual([
      { key: 'env', occurrences: 3 },
      { key: 'http.method', occurrences: 1 },
    ]);
  });

  it('rejects a reversed range before querying', async () => {
    const { engine, query } = stubEngine();
    await expect(engine.discoverMetadataKeys({ ...discoverBase, from: discoverBase.to, to: discoverBase.from })).rejects.toBeInstanceOf(RangeError);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('clickhouse sessions', () => {
  const sessionBase = {
    projectId: '00000000-0000-0000-0000-000000000001',
    from: at('2026-01-01T10:00:00.000Z'),
    to: at('2026-01-01T11:00:00.000Z'),
    limit: 2,
  };
  const row = (sessionId: string, lastIso: string, extra: Record<string, unknown> = {}) => ({
    session_id: sessionId,
    min_service: 'api',
    first_ms: String(at('2026-01-01T10:00:00.000Z').getTime()),
    last_ms: String(at(lastIso).getTime()),
    event_count: '3',
    error_count: '1',
    ...extra,
  });

  it('limit clamps to 200 and fetches one extra row', async () => {
    const { engine, query } = stubEngine();
    await engine.listSessions({ ...sessionBase, limit: 9999 });
    expect(lastCall(query).query_params.p_limit).toBe(201);
    await engine.listSessions(sessionBase);
    expect(lastCall(query).query_params.p_limit).toBe(3);
  });

  it('empty session ids are excluded and the project and window are always scoped', () => {
    const native = translateListSessions({ ...sessionBase, service: 'api' }, 2, null);
    const query = native.query as string;
    expect(query).toContain(
      'FROM logs PREWHERE project_id = {p_pid:String} AND time >= {p_from:DateTime64(3)} AND time <= {p_to:DateTime64(3)}',
    );
    expect(query).toContain("WHERE session_id IS NOT NULL AND session_id != '' AND service = {p_service:String}");
    expect(query).toContain('min(toString(service)) AS min_service');
    expect(query).toContain("countIf(level IN ('error', 'critical')) AS error_count");
    expect(query).toContain('GROUP BY session_id ORDER BY last_ms DESC, session_id ASC LIMIT {p_limit:UInt32}');
    expect(query).not.toContain('HAVING');
    expect((native.parameters as Record<string, unknown>[])[0]).toMatchObject({ p_service: 'api', p_limit: 3 });
  });

  it('a cursor continues strictly after its row at millisecond precision', () => {
    const last = at('2026-01-01T10:05:00.123Z');
    const native = translateListSessions(sessionBase, 2, { lastEvent: last, sessionId: 's-1', projectId: sessionBase.projectId });
    expect(native.query).toContain('HAVING last_ms < {p_cms:Int64} OR (last_ms = {p_cms:Int64} AND session_id > {p_csid:String})');
    expect((native.parameters as Record<string, unknown>[])[0]).toMatchObject({ p_cms: last.getTime(), p_csid: 's-1' });
    expect((native.parameters as Record<string, unknown>[])[0]).not.toHaveProperty('p_cpid');
  });

  it('several projects: an IN list, grouped by project and session, ties and cursor on the project', () => {
    const multi = { ...sessionBase, projectId: ['p1', 'p2'] };
    const first = translateListSessions(multi, 2, null);
    const query = first.query as string;
    expect(query).toContain('PREWHERE project_id IN {p_pid:Array(String)} AND time >=');
    expect(query).toContain('SELECT toString(project_id) AS pid, session_id,');
    expect(query).toContain('GROUP BY project_id, session_id ORDER BY last_ms DESC, session_id ASC, pid ASC LIMIT {p_limit:UInt32}');
    expect((first.parameters as Record<string, unknown>[])[0]).toMatchObject({ p_pid: ['p1', 'p2'] });

    const last = at('2026-01-01T10:05:00.123Z');
    const next = translateListSessions(multi, 2, { lastEvent: last, sessionId: 's-1', projectId: 'p1' });
    expect(next.query).toContain(
      'HAVING last_ms < {p_cms:Int64} OR (last_ms = {p_cms:Int64} AND (session_id > {p_csid:String}' +
      ' OR (session_id = {p_csid:String} AND toString(project_id) > {p_cpid:String})))',
    );
    expect((next.parameters as Record<string, unknown>[])[0]).toMatchObject({ p_cms: last.getTime(), p_csid: 's-1', p_cpid: 'p1' });
  });

  it('several projects: each row carries its project and the cursor round-trips it', async () => {
    const { engine, query } = stubEngine([
      row('s1', '2026-01-01T10:05:00.000Z', { pid: 'p2' }),
      row('s1', '2026-01-01T10:04:00.000Z', { pid: 'p1' }),
      row('s3', '2026-01-01T10:01:00.000Z', { pid: 'p1' }),
    ]);
    const page = await engine.listSessions({ ...sessionBase, projectId: ['p1', 'p2'] });
    expect(page.sessions.map((s) => [s.projectId, s.sessionId])).toEqual([['p2', 's1'], ['p1', 's1']]);
    expect(decodeSessionCursor(page.nextCursor!)).toEqual({ lastEvent: at('2026-01-01T10:04:00.000Z'), sessionId: 's1', projectId: 'p1' });
    await engine.listSessions({ ...sessionBase, projectId: ['p1', 'p2'], cursor: page.nextCursor });
    expect(lastCall(query).query_params).toMatchObject({ p_csid: 's1', p_cpid: 'p1' });
  });

  it('the engine returns a cursor only when more rows exist, and it round-trips', async () => {
    const more = stubEngine([row('s1', '2026-01-01T10:05:00.000Z'), row('s2', '2026-01-01T10:05:00.000Z'), row('s3', '2026-01-01T10:01:00.000Z')]);
    const page = await more.engine.listSessions(sessionBase);
    expect(page.sessions.map((s) => s.sessionId)).toEqual(['s1', 's2']);
    expect(page.sessions[0]).toEqual({
      projectId: sessionBase.projectId,
      sessionId: 's1',
      service: 'api',
      firstEvent: at('2026-01-01T10:00:00.000Z'),
      lastEvent: at('2026-01-01T10:05:00.000Z'),
      eventCount: 3,
      errorCount: 1,
    });
    expect(decodeSessionCursor(page.nextCursor!)).toEqual({ lastEvent: at('2026-01-01T10:05:00.000Z'), sessionId: 's2', projectId: sessionBase.projectId });

    await more.engine.listSessions({ ...sessionBase, cursor: page.nextCursor });
    expect(lastCall(more.query).query_params).toMatchObject({ p_csid: 's2', p_cms: at('2026-01-01T10:05:00.000Z').getTime() });

    const last = stubEngine([row('s3', '2026-01-01T10:01:00.000Z')]);
    expect((await last.engine.listSessions(sessionBase)).nextCursor).toBeUndefined();
  });

  it('an invalid cursor rejects with RangeError before querying', async () => {
    const { engine, query } = stubEngine();
    await expect(engine.listSessions({ ...sessionBase, cursor: '%%%' })).rejects.toBeInstanceOf(RangeError);
    expect(query).not.toHaveBeenCalled();
  });

  it('presence is a LIMIT 1 probe without grouping', async () => {
    const native = translateHasSessions(sessionBase);
    expect(native.query).toBe(
      "SELECT 1 FROM logs PREWHERE project_id = {p_pid:String} AND time >= {p_from:DateTime64(3)} AND time <= {p_to:DateTime64(3)} WHERE session_id IS NOT NULL AND session_id != '' LIMIT 1",
    );
    expect((await stubEngine([{ '1': 1 }]).engine.hasSessions(sessionBase))).toBe(true);
    expect((await stubEngine([]).engine.hasSessions(sessionBase))).toBe(false);
  });
});
