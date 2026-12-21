import { describe, it, expect } from 'vitest';
import {
  buildSpanConditions,
  buildTraceConditions,
  entryKinds,
  entryProbeSql,
  latencyCounts,
  latencyHistogramSql,
  operationStatRows,
  operationStatsSql,
  routeAttributeFilters,
  spanAggregatePercentilesSql,
  spanAggregateSeriesSql,
  spanHeatmapSql,
  spanDurationRankSql,
  spanAttributeKeysSql,
  traceStatsSql,
  spanAggregateSql,
  spanOrderSql,
  spanTimeseriesSql,
  traceFacetSql,
  traceOrderSql,
  traceSpanMatchSql,
} from './apm-queries.js';
import { serviceDependenciesSql as mpServiceDependenciesSql, serviceHealthSql as mpServiceHealthSql } from './apm-queries.js';
import type { MetadataFilter, SpanAggregateParams, SpanQueryParams } from '../../core/types.js';

const from = new Date('2026-01-05T10:00:00.000Z');
const to = new Date('2026-01-05T12:00:00.000Z');
const eq = (key: string, value: string): MetadataFilter => ({ key, op: 'equals', value, include_missing: false });

describe('spanAggregateSql', () => {
  const agg = (groupBy: SpanAggregateParams['groupBy'], extra: Partial<SpanAggregateParams> = {}) =>
    spanAggregateSql('public', { projectId: 'p1', from, to, groupBy: groupBy ?? [], orderBy: 'count', limit: 20, ...extra });
  const EVIL = "x'); DROP TABLE spans; --";

  it('binds an attribute key: never in the query text, same text for any key', () => {
    const evil = agg([{ attribute: EVIL }]);
    const plain = agg([{ attribute: 'route' }]);
    expect(evil.top.query).not.toContain('DROP');
    expect(evil.total!.query).not.toContain('DROP');
    expect(evil.top.parameters).toContain(EVIL);
    expect(evil.total!.parameters).toContain(EVIL);
    expect(evil.top.query).toBe(plain.top.query);
    expect(evil.total!.query).toBe(plain.total!.query);
  });

  it('groups by the dimension aliases, orders by the measure then byte order with nulls last', () => {
    const { top, total } = agg([{ field: 'service' }, { attribute: 'resource.env' }], { orderBy: 'p95Ms', limit: 7 });
    expect(top.query).toContain('service_name AS g0');
    expect(top.query).toContain('resource_attributes->');
    expect(top.query).toContain('GROUP BY g0, g1');
    expect(top.query).toMatch(/ORDER BY percentile_cont\(0\.95\) WITHIN GROUP \(ORDER BY duration_ms\) DESC, g0 COLLATE "C" ASC NULLS LAST, g1 COLLATE "C" ASC NULLS LAST LIMIT \$\d+$/);
    expect(top.parameters!.at(-1)).toBe(7);
    expect(top.parameters).toContain('env');
    expect(total!.parameters!.at(-1)).toBe(10_000);
    expect(top.query).toContain('time >= $1');
  });

  it('zero dimensions: one HAVING-guarded row and no total query', () => {
    const { top, total } = agg([]);
    expect(top.query).not.toContain('GROUP BY');
    expect(top.query).toContain('HAVING COUNT(*) > 0');
    // One group: a second pass would read the same spans again.
    expect(top.query).toContain('percentile_cont(ARRAY[0.5, 0.95, 0.99])');
    expect(total).toBeNull();
  });

  it('minStored, onlyGroups and the direction apply to both queries, every value bound', () => {
    const { top, total } = agg([{ field: 'service' }, { attribute: 'region' }], { orderDirection: 'asc', minStored: 7, onlyGroups: [['api', null], ['web', EVIL]] });
    for (const q of [top, total!]) {
      expect(q.query).toMatch(/WHERE \(\(g0 = \$\d+ AND g1 IS NULL\) OR \(g0 = \$\d+ AND g1 = \$\d+\)\) GROUP BY g0, g1 HAVING COUNT\(\*\) >= \$\d+::bigint/);
      expect(q.query).not.toContain('DROP');
      expect(q.parameters!.slice(-5, -1)).toEqual(['api', 'web', EVIL, 7]);
    }
    expect(top.query).toMatch(/ORDER BY SUM\(w\) ASC, g0 COLLATE "C" ASC NULLS LAST/);
  });

  it.each(['count', 'errorCount', 'errorRate', 'avgMs', 'sumMs'] as const)('ordered by %s the top groups query sorts no durations', (orderBy) => {
    expect(agg([{ field: 'service' }], { orderBy }).top.query).not.toContain('percentile_cont');
  });

  it.each(['p50Ms', 'p95Ms', 'p99Ms'] as const)('ordered by %s it returns every percentile itself', (orderBy) => {
    expect(agg([{ field: 'service' }], { orderBy }).top.query).toContain('percentile_cont(ARRAY[0.5, 0.95, 0.99])');
  });
});

describe('spanAggregatePercentilesSql', () => {
  it('computes the percentiles of the given groups only, values bound, with the predicate of the series query', () => {
    const scope = { projectId: 'p1', from, to, groupBy: [{ field: 'service' as const }, { attribute: 'tier' }], orderBy: 'count' as const, limit: 20 };
    const groups = [['api', 'gold'], ['web', null]];
    const q = spanAggregatePercentilesSql('public', scope, groups);
    const predicate = /WHERE (\(\(g0.*?\)\)) GROUP BY/.exec(q.query as string)![1];
    expect(spanAggregateSeriesSql('public', { ...scope, bucketSeconds: 60 }, groups).query).toContain(predicate);
    expect(q.query).toContain('GROUP BY g0, g1');
    expect(q.query).not.toContain('gold');
    expect(q.parameters).toEqual(expect.arrayContaining(['api', 'gold', 'web', 'tier']));
  });
});

describe('spanAggregateSeriesSql', () => {
  const scope = (groupBy: SpanAggregateParams['groupBy']) =>
    ({ projectId: 'p1', from, to, groupBy: groupBy ?? [], orderBy: 'count' as const, limit: 20, bucketSeconds: 3600 });

  it('binds every group value, a null value renders IS NULL, buckets are epoch multiples', () => {
    const q = spanAggregateSeriesSql('public', scope([{ field: 'service' }, { attribute: 'tier' }]), [['api', 'gold'], ['web', null]]);
    expect(q.query).toContain('((g0 = $');
    expect(q.query).toContain('g1 IS NULL');
    expect(q.query).not.toContain("'api'");
    expect(q.query).not.toContain('gold');
    expect(q.parameters).toEqual(expect.arrayContaining(['api', 'gold', 'web', 'tier', 3600]));
    expect(q.query).toContain('floor(extract(epoch FROM time) / $');
    expect(q.query).toContain('GROUP BY g0, g1, bucket_s ORDER BY bucket_s ASC');
  });

  it('zero dimensions: no group predicate', () => {
    const q = spanAggregateSeriesSql('public', scope([]), [[]]);
    expect(q.query).not.toContain(' OR ');
    expect(q.query).toContain('GROUP BY bucket_s');
  });
});

describe('spanHeatmapSql', () => {
  it('groups by the epoch bucket of time and the upper-inclusive latency index, every value bound', () => {
    const q = spanHeatmapSql('public', {
      projectId: 'p1', from, to, bucketSeconds: 300, attributeFilters: [eq('route', "/x'; --")], minDurationMs: 5,
    });
    expect(q.query).toContain('time >= $1');
    expect(q.query).toContain('floor(extract(epoch FROM time) / $');
    expect(q.query).toContain('16 - width_bucket((-duration_ms)::float8, $');
    expect(q.query).toContain('GROUP BY 1, 2 ORDER BY 1 ASC, 2 ASC');
    expect(q.query).not.toContain("/x'");
    expect(q.parameters).toEqual(expect.arrayContaining([[`{"route":"/x'; --"}`], 300, 5]));
    expect(q.query).not.toContain('start_time');
  });
});

describe('spanDurationRankSql', () => {
  it('counts below, equal and all spans of one operation in one read, every value bound', () => {
    const operationName = "GET /x' OR '1'='1";
    const q = spanDurationRankSql('public', { projectId: 'p1', serviceName: 'api', operationName, from, to, durationMs: 20 });
    expect(q.query.match(/FROM public\.spans/g)).toHaveLength(1);
    expect(q.query).toContain('time >= $1');
    expect(q.query).toMatch(/FILTER \(WHERE duration_ms < \$\d+::float8\)/);
    expect(q.query).toMatch(/FILTER \(WHERE duration_ms = \$\d+::float8\)/);
    expect(q.query).not.toContain('GET /x');
    expect(q.query).not.toContain('start_time');
    expect(q.parameters).toEqual([from, to, ['p1'], ['api'], [operationName], 20]);
  });
});

describe('spanAttributeKeysSql', () => {
  it('samples the newest spans of each project with an equality on project_id, then counts keys of both columns', () => {
    const q = spanAttributeKeysSql('public', { projectId: ['p1', 'p2', 'p1'], from, to, serviceName: "a'; --", limit: 7 });
    expect(q.query.match(/FROM public\.spans/g)).toHaveLength(2);
    expect(q.query).not.toContain('project_id = ANY');
    expect(q.query).toContain("jsonb_typeof(d.doc) = 'object'");
    expect(q.query).toContain("jsonb_typeof(t.value) = 'object'");
    expect(q.query).toContain('COLLATE "C"');
    expect(q.query).not.toContain("a'; --");
    expect(q.query).not.toContain('start_time');
    expect(q.parameters).toEqual([from, to, ["a'; --"], 2000, 'p1', 'p2', 7]);
  });
});

describe('timescale traceStatsSql', () => {
  it('aggregates the traces of the shared trace conditions in one read, every value bound', () => {
    const params = { projectId: 'p1', from, to, operation: "x'; --", operationExact: "y'; --", error: true, rootServiceName: 'api' };
    const q = traceStatsSql('public', params);
    expect(String(q.query).match(/FROM public\.traces WHERE/g)).toHaveLength(1);
    expect(q.query).toContain(buildTraceConditions(params, 1, 'public').conditions.join(' AND '));
    expect(q.query).not.toContain("'; --");
    expect(q.query).not.toContain('LIMIT');
  });
});

describe('buildSpanConditions', () => {
  it('keeps the time range first and today filters', () => {
    const r = buildSpanConditions({ projectId: 'p1', serviceName: ['api'], kind: 'SERVER', statusCode: 'ERROR', traceId: 't1', from, to }, 1);
    expect(r.conditions).toEqual([
      'time >= $1',
      'time <= $2',
      'project_id = ANY($3)',
      'trace_id = ANY($4)',
      'service_name = ANY($5)',
      'kind = ANY($6)',
      'status_code = ANY($7)',
    ]);
    expect(r.values).toEqual([from, to, ['p1'], ['t1'], ['api'], ['SERVER'], ['ERROR']]);
    expect(r.nextIdx).toBe(8);
  });

  it('duration filters are bound parameters and time stays the range column', () => {
    const r = buildSpanConditions({ projectId: 'p1', from, to, minDurationMs: 12.5, maxDurationMs: 300 }, 1);
    expect(r.conditions).toEqual(['time >= $1', 'time <= $2', 'project_id = ANY($3)', 'duration_ms >= $4::float8', 'duration_ms <= $5::float8']);
    expect(r.values).toEqual([from, to, ['p1'], 12.5, 300]);
    expect(r.conditions.join(' ')).not.toContain('start_time');
    expect(r.nextIdx).toBe(6);
  });

  it('exclusive bounds', () => {
    const r = buildSpanConditions({ from, to, fromExclusive: true, toExclusive: true }, 1);
    expect(r.conditions).toEqual(['time > $1', 'time < $2']);
  });

  it('operation and legacy operationName both filter operation_name', () => {
    expect(buildSpanConditions({ operationName: 'GET /x', from, to }, 1).conditions).toContain('operation_name = ANY($3)');
    expect(buildSpanConditions({ operationName: ['a', 'b'], from, to }, 1).values).toContainEqual(['a', 'b']);
    expect(buildSpanConditions({ operation: 'GET /x', from, to } as SpanQueryParams, 1).conditions).toContain('operation_name = $3');
    const both = buildSpanConditions({ operationName: ['a', 'b'], operation: 'a', from, to } as SpanQueryParams, 1);
    expect(both.conditions).toEqual(['time >= $1', 'time <= $2', 'operation_name = ANY($3)', 'operation_name = $4']);
  });

  it('attribute filters route resource-prefixed keys to resource_attributes', () => {
    const r = buildSpanConditions({ from, to, attributeFilters: [eq('resource.service.version', '1.2'), eq('http.route', '/x')] }, 1);
    expect(r.conditions[2]).toContain('(attributes @> ANY($3::jsonb[]))');
    expect(r.conditions[2]).toContain('COALESCE(attributes -> ($6::text[])[1]');
    expect(r.conditions[2]).not.toContain('resource_attributes');
    expect(r.conditions[3]).toContain('(resource_attributes @> ANY($8::jsonb[])');
    expect(r.conditions[3]).toContain('COALESCE(resource_attributes -> ($13::text[])[1]');
    expect(r.values).toEqual([
      from, to,
      ['{"http.route":"/x"}'], ['http'], ['{"http":{"route":"/x"}}'], ['http.route', 'http', 'route'], ['/x'],
      ['{"service.version":"1.2"}', '{"service.version":1.2}'], 'service.version', ['1.2'],
      ['service'], ['{"service":{"version":"1.2"}}', '{"service":{"version":1.2}}'], ['service.version', 'service', 'version'], ['1.2'],
    ]);
    expect(r.nextIdx).toBe(15);
  });
});

describe('routeAttributeFilters', () => {
  it('strips the resource prefix and keeps other keys', () => {
    const { attributes, resource } = routeAttributeFilters([eq('resource.host.name', 'a'), eq('db.system', 'pg'), eq('resource.', 'x')]);
    expect(resource.map((f) => f.key)).toEqual(['host.name']);
    expect(attributes.map((f) => f.key)).toEqual(['db.system', 'resource.']);
  });
});

describe('spanOrderSql', () => {
  it('sortBy duration maps to duration_ms with a span_id tie-break', () => {
    expect(spanOrderSql({ sortBy: 'duration', sortOrder: 'desc' })).toBe('ORDER BY duration_ms DESC, span_id ASC');
    expect(spanOrderSql({ sortBy: 'duration_ms', sortOrder: 'desc' })).toBe('ORDER BY duration_ms DESC, span_id ASC');
  });

  it('legacy keys keep working, text keys sort in byte order', () => {
    expect(spanOrderSql({ sortBy: 'end_time' })).toBe('ORDER BY end_time ASC, span_id ASC');
    expect(spanOrderSql({ sortBy: 'service_name', sortOrder: 'desc' })).toBe('ORDER BY service_name COLLATE "C" DESC, span_id ASC');
  });

  it('defaults and unknown values fall back to start_time ASC', () => {
    expect(spanOrderSql({})).toBe('ORDER BY start_time ASC, span_id ASC');
    expect(spanOrderSql({ sortBy: 'span_id; DROP TABLE spans' as never, sortOrder: 'sideways' as never })).toBe(
      'ORDER BY start_time ASC, span_id ASC',
    );
    expect(spanOrderSql({ sortBy: 'constructor' as never })).toBe('ORDER BY start_time ASC, span_id ASC');
  });
});

describe('traceSpanMatchSql', () => {
  it('is inactive without operation or attribute filters', () => {
    expect(traceSpanMatchSql({ from, to }, 5, 'public')).toEqual({ condition: null, values: [], nextIdx: 5 });
    expect(traceSpanMatchSql({ from, to, attributeFilters: [] }, 5, 'public').condition).toBeNull();
  });

  it('trace span-match block is an EXISTS on the same project and trace, inside the window', () => {
    const r = traceSpanMatchSql({ from, to, operation: 'GET /x' }, 4, 'public');
    expect(r.condition).toBe(
      'EXISTS (SELECT 1 FROM public.spans s WHERE s.project_id = traces.project_id AND s.trace_id = traces.trace_id AND s.time >= $4 AND s.time <= $5 AND s.operation_name = $6)',
    );
    expect(r.values).toEqual([from, to, 'GET /x']);
    expect(r.nextIdx).toBe(7);
  });

  it('attribute filters apply to the same span', () => {
    const r = traceSpanMatchSql({ from, to, attributeFilters: [eq('http.method', 'POST'), eq('resource.env', 'prod')] }, 1, 'public');
    expect(r.condition).toContain('COALESCE(s.attributes -> (');
    expect(r.condition).toMatch(/ AND \(s\.resource_attributes @> ANY\(\$\d+::jsonb\[\]\)\)\)$/);
    expect(r.condition?.match(/EXISTS/g)).toHaveLength(1);
  });
});

describe('trace root filters and facets', () => {
  const INJECTION = "x'; DROP TABLE traces; --";
  const SERVICE = "a,b' OR '1'='1";

  it('root service and root operation are bound parameters, never SQL text', () => {
    const r = buildTraceConditions({ from, to, projectId: 'p1', rootServiceName: SERVICE, operationExact: INJECTION }, 1, 'public');
    const sql = r.conditions.join(' AND ');
    expect(sql).not.toContain(INJECTION);
    expect(sql).not.toContain('DROP');
    expect(sql).not.toContain('a,b');
    expect(sql).toContain("COALESCE(NULLIF(root_service_name, ''), service_name) = ANY($4)");
    expect(sql).toContain('root_operation_name = $5');
    expect(sql).toContain('project_id = $3');
    expect(r.values).toEqual([from, to, 'p1', [SERVICE], INJECTION]);
    expect(r.nextIdx).toBe(6);
  });

  it('organization, project and the span-match block share the numbering', () => {
    const r = buildTraceConditions({ from, to, organizationId: 'o1', projectId: ['p1', 'p2'], operation: 'db.query' }, 1, 's1');
    expect(r.conditions).toContain('organization_id = ANY($3)');
    expect(r.conditions).toContain('project_id = ANY($4)');
    expect(r.conditions.at(-1)).toContain('EXISTS (SELECT 1 FROM s1.spans s');
    expect(r.values).toEqual([from, to, ['o1'], ['p1', 'p2'], from, to, 'db.query']);
  });

  it('facet reads group, order by count then byte order and bind the limit', () => {
    const params = { from, to, projectId: 'p1', operationExact: INJECTION };
    const status = traceFacetSql('public', params, 'status', 20);
    expect(status.query).toMatch(/^SELECT error AS value, COUNT\(\*\)::bigint AS n FROM public\.traces WHERE .* GROUP BY error$/);
    const services = traceFacetSql('public', params, 'services', 7);
    expect(services.query).toContain(`ORDER BY n DESC, COALESCE(NULLIF(root_service_name, ''), service_name) COLLATE "C" ASC LIMIT $5`);
    expect(services.parameters).toEqual([from, to, 'p1', INJECTION, 7]);
    const operations = traceFacetSql('public', params, 'operations', 7);
    expect(operations.query).toContain("root_operation_name <> ''");
    for (const q of [status.query, services.query, operations.query]) expect(q).not.toContain(INJECTION);
  });
});

describe('traceOrderSql', () => {
  it('trace sort defaults to start_time desc with trace_id tie-break', () => {
    expect(traceOrderSql({})).toBe('ORDER BY start_time DESC, trace_id ASC');
  });

  it('sortBy duration asc', () => {
    expect(traceOrderSql({ sortBy: 'duration', sortOrder: 'asc' })).toBe('ORDER BY duration_ms ASC, trace_id ASC');
  });
});

describe('entry span queries', () => {
  const scope = { projectId: 'p1', from, to };

  it('kinds default to SERVER and CONSUMER', () => {
    expect(entryKinds(undefined)).toEqual(['SERVER', 'CONSUMER']);
    expect(entryKinds(['CLIENT'])).toEqual(['CLIENT']);
    const r = operationStatsSql('public', { ...scope, limit: 100 }, 'kinds');
    expect(r.parameters).toContainEqual(['SERVER', 'CONSUMER']);
    expect(r.query).toContain('kind = ANY($4)');
  });

  it('scope is the project, the inclusive window and the optional service', () => {
    const r = operationStatsSql('public', { ...scope, service: 'api', limit: 7 }, 'kinds');
    expect(r.query).toContain('FROM public.spans WHERE project_id = $1 AND time >= $2 AND time <= $3 AND service_name = $4 AND kind = ANY($5)');
    expect(r.parameters).toEqual(['p1', from, to, 'api', ['SERVER', 'CONSUMER'], 7]);
  });

  it('root mode selects parent_span_id IS NULL OR parent_span_id = \'\'', () => {
    const r = operationStatsSql('public', { ...scope, limit: 100 }, 'root');
    expect(r.query).toContain("(parent_span_id IS NULL OR parent_span_id = '')");
    expect(r.query).not.toContain('kind = ANY');
    expect(r.parameters).toEqual(['p1', from, to, 100]);
  });

  it('stats use exact percentiles and order by count then names in byte order', () => {
    const sql = operationStatsSql('public', { ...scope, limit: 100 }, 'kinds').query as string;
    expect(sql).toContain('percentile_cont(ARRAY[0.5, 0.95, 0.99]) WITHIN GROUP (ORDER BY duration_ms)');
    expect(sql).toContain("COALESCE(SUM(COALESCE(sample_weight, 1)) FILTER (WHERE status_code = 'ERROR'), 0) AS error_count");
    expect(sql).toContain('GROUP BY service_name, operation_name');
    expect(sql).toMatch(/ORDER BY cnt DESC, service_name COLLATE "C" ASC, operation_name COLLATE "C" ASC LIMIT \$\d+$/);
  });

  it('the entry probe looks for one span of the default kinds in scope', () => {
    const r = entryProbeSql('public', { ...scope, service: 'api' });
    expect(r.query).toBe('SELECT 1 FROM public.spans WHERE project_id = $1 AND time >= $2 AND time <= $3 AND service_name = $4 AND kind = ANY($5) LIMIT 1');
    expect(r.parameters).toEqual(['p1', from, to, 'api', ['SERVER', 'CONSUMER']]);
  });

  it('latency thresholds are the negated bounds, upper-inclusive buckets', () => {
    const r = latencyHistogramSql('public', { ...scope, operation: 'GET /x' }, 'kinds');
    expect(r.query).toContain('16 - width_bucket((-duration_ms)::float8, $');
    expect(r.query).toContain('operation_name = $');
    expect(r.parameters).toContainEqual([-60000, -30000, -20000, -10000, -5000, -2000, -1000, -500, -200, -100, -50, -20, -10, -5, -2, -1]);
  });

  it('maps stat rows and bucket rows', () => {
    expect(
      operationStatRows([{ service_name: 'api', operation_name: 'GET', cnt: '4', error_count: '1', avg_ms: 2.5, p: [2.5, 3.85, 3.97] }]),
    ).toEqual([{ service: 'api', operation: 'GET', count: 4, errorCount: 1, avgMs: 2.5, p50Ms: 2.5, p95Ms: 3.85, p99Ms: 3.97 }]);
    const counts = latencyCounts([{ idx: 0, n: '2' }, { idx: '16', n: 1 }]);
    expect(counts).toHaveLength(17);
    expect(counts[0]).toBe(2);
    expect(counts[16]).toBe(1);
    expect(counts.slice(1, 16).every((c) => c === 0)).toBe(true);
  });
});

describe('spanTimeseriesSql', () => {
  const tsBase = { projectIds: ['p1', 'p2'], from, to };

  it('a calendar bucket keeps the date_trunc query and its parameter order', () => {
    const native = spanTimeseriesSql('public', { ...tsBase, bucket: 'hour', serviceName: 'api' });
    const sql = native.query as string;
    expect(sql).toContain("date_trunc('hour', start_time) AS bucket");
    expect(sql).toContain('FROM public.spans WHERE project_id = ANY($1) AND start_time >= $2 AND start_time <= $3 AND service_name = $4');
    expect(sql).toContain('GROUP BY 1 ORDER BY 1 ASC');
    expect(native.parameters).toEqual([['p1', 'p2'], from, to, 'api']);
    expect(spanTimeseriesSql('public', { ...tsBase, bucket: 'day' }).query).toContain("date_trunc('day', start_time) AS bucket");
  });

  it('bucketSeconds buckets on epoch seconds, bound as a parameter', () => {
    const native = spanTimeseriesSql('public', { ...tsBase, bucketSeconds: 300 });
    expect(native.query).toContain('(floor(extract(epoch FROM start_time) / $4) * $4)::bigint AS bucket_s');
    expect(native.query).not.toContain('date_trunc');
    expect(native.parameters).toEqual([['p1', 'p2'], from, to, 300]);
  });

  it('service list, kinds and attribute filters reuse the span predicates', () => {
    const native = spanTimeseriesSql('public', {
      ...tsBase,
      bucketSeconds: 60,
      serviceName: ['api', 'worker'],
      kinds: ['SERVER', 'CONSUMER'],
      attributeFilters: [eq('resource.host.name', 'vps-app'), eq('http.method', 'GET')],
    });
    const sql = native.query as string;
    expect(sql).toContain('service_name = ANY($4)');
    expect(sql).toContain('kind = ANY($5)');
    expect(sql).toContain('(attributes @> ANY($6::jsonb[]))');
    expect(sql).toContain('COALESCE(attributes -> ($9::text[])[1]');
    expect(sql).toContain('(resource_attributes @> ANY($11::jsonb[]))');
    expect(sql).toContain('/ $16) * $16)::bigint AS bucket_s');
    expect(native.parameters).toEqual([
      ['p1', 'p2'], from, to, ['api', 'worker'], ['SERVER', 'CONSUMER'],
      ['{"http.method":"GET"}'], ['http'], ['{"http":{"method":"GET"}}'], ['http.method', 'http', 'method'], ['GET'],
      ['{"host.name":"vps-app"}'], ['host'], ['{"host":{"name":"vps-app"}}'], ['host.name', 'host', 'name'], ['vps-app'], 60,
    ]);
  });

  it('groupByService selects, groups and orders by service_name in byte order', () => {
    const native = spanTimeseriesSql('public', { ...tsBase, bucketSeconds: 300, serviceName: ['api', 'worker'], groupByService: true });
    const sql = native.query as string;
    expect(sql).toContain('AS bucket_s, service_name, SUM(COALESCE(sample_weight, 1)) AS span_count');
    expect(sql).toMatch(/GROUP BY 1, service_name ORDER BY 1 ASC, service_name COLLATE "C" ASC$/);
    expect(native.parameters).toEqual([['p1', 'p2'], from, to, ['api', 'worker'], 300]);
    const plain = spanTimeseriesSql('public', { ...tsBase, bucket: 'hour' }).query as string;
    expect(plain).not.toContain('service_name');
    expect(plain).toMatch(/GROUP BY 1 ORDER BY 1 ASC$/);
  });
});

describe('project lists in the entry span and service map SQL', () => {
  const window = { from: new Date('2026-01-09T10:00:00Z'), to: new Date('2026-01-09T11:00:00Z') };

  it('one project binds = $1 as before, a list binds = ANY($1)', () => {
    const one = operationStatsSql('public', { projectId: 'p1', ...window, limit: 10 }, 'kinds');
    expect(one.query).toContain('project_id = $1');
    expect(one.parameters![0]).toBe('p1');
    const many = operationStatsSql('public', { projectId: ['p1', 'p2'], ...window, limit: 10 }, 'kinds');
    expect(many.query).toContain('project_id = ANY($1)');
    expect(many.parameters![0]).toEqual(['p1', 'p2']);
  });

  it('service health takes a list', () => {
    expect(mpServiceHealthSql('public', 'p1', window.from, window.to).query).toContain('project_id = $1');
    const many = mpServiceHealthSql('public', ['p1', 'p2'], window.from, window.to);
    expect(many.query).toContain('project_id = ANY($1)');
    expect(many.parameters![0]).toEqual(['p1', 'p2']);
  });

  it('dependencies of one project keep the same-project join; a list puts both sides in the list instead', () => {
    const one = mpServiceDependenciesSql('public', 'p1', window.from, window.to).query as string;
    expect(one).toContain('AND parent.project_id = child.project_id');
    expect(one).toContain('WHERE child.project_id = $1 AND');
    const many = mpServiceDependenciesSql('public', ['p1', 'p2'], window.from, window.to);
    expect(many.query).not.toContain('parent.project_id = child.project_id');
    expect(many.query).toContain('child.project_id = ANY($1) AND parent.project_id = ANY($1)');
    expect(many.parameters![0]).toEqual(['p1', 'p2']);
  });
});
