import { QueryTranslator, type NativeQuery } from '../../core/query-translator.js';
import { sampleOrderAt, type SampleWindow } from '../../core/log-sample.js';
import { LOG_SAMPLE_MESSAGE_CHARS } from '../../core/constants.js';
import { GLOBAL_SCOPE } from '../../core/types.js';
import { FACETS_SAMPLE_SIZE, FACETS_SCAN_LIMIT } from '../../core/constants.js';
import type {
  AggregateParams,
  AggregationInterval,
  CountParams,
  DeleteByTimeRangeParams,
  DistinctParams,
  LogFacetField,
  LogFacetsParams,
  LogFilterParams,
  LogHistogramParams,
  MetadataFilter,
  QueryParams,
  TopValuesParams,
} from '../../core/types.js';
import { compileExpression } from './expression.js';
import { compileTextQuery, resolveTextQuery } from './text-query.js';
import { bindJsonKey, chJsonScalarExpr, compileJsonFilters } from './json-path.js';

/** ClickHouse can't parse 0 as DateTime64(3) - clamp to 1ms after epoch */
export function toDateTime64(date: Date): number {
  return Math.max(date.getTime() / 1000, 0.001);
}

/**
 * A time in a row to insert: seconds with three decimals, as text. ClickHouse
 * up to 26.3 reads a bare number as milliseconds, 26.8 as seconds, which put
 * every row into the year 9999. The text is read alike by all of them, in any
 * time zone of the server.
 */
export function insertTime(date: Date): string {
  return (date.getTime() / 1000).toFixed(3).padStart(14, '0');
}

const INTERVAL_MAP: Record<AggregationInterval, string> = {
  '1m': '1 MINUTE',
  '5m': '5 MINUTE',
  '15m': '15 MINUTE',
  '1h': '1 HOUR',
  '6h': '6 HOUR',
  '1d': '1 DAY',
  '1w': '1 WEEK',
};

export class ClickHouseQueryTranslator extends QueryTranslator {
  private tableName: string;

  constructor(tableName = 'logs') {
    super();
    this.tableName = tableName;
  }

  /**
   * The one log filter used by query, count, histogram and facets.
   * PREWHERE: project, time bounds, traceId, sessionId, spanId (primary key
   * and bloom filter indexes). WHERE: service, level, hostname, text,
   * metadata, exclude. Hostname include and exclude read the materialized
   * `hostname` column (same value as JSONExtractString(metadata, 'hostname')).
   */
  buildLogPredicates(params: LogFilterParams): {
    prewhere: string[];
    where: string[];
    queryParams: Record<string, unknown>;
  } {
    const prewhere: string[] = [];
    const where: string[] = [];
    const queryParams: Record<string, unknown> = {};

    if (params.projectId !== GLOBAL_SCOPE) {
      this.pushClickHouseFilter(prewhere, queryParams, 'project_id', params.projectId);
    }

    prewhere.push(`time ${params.fromExclusive ? '>' : '>='} {p_from:DateTime64(3)}`);
    queryParams.p_from = toDateTime64(params.from);
    prewhere.push(`time ${params.toExclusive ? '<' : '<='} {p_to:DateTime64(3)}`);
    queryParams.p_to = toDateTime64(params.to);

    if (params.traceId !== undefined) {
      prewhere.push(`trace_id = {p_trace_id:String}`);
      queryParams.p_trace_id = params.traceId;
    }
    if (params.sessionId !== undefined) {
      prewhere.push(`session_id = {p_session_id:String}`);
      queryParams.p_session_id = params.sessionId;
    }
    if (params.spanId !== undefined) {
      prewhere.push(`span_id = {p_span_id:String}`);
      queryParams.p_span_id = params.spanId;
    }

    if (params.service !== undefined) {
      this.pushClickHouseFilter(where, queryParams, 'service', params.service);
    }
    if (params.level !== undefined) {
      this.pushClickHouseFilter(where, queryParams, 'level', params.level);
    }
    if (params.hostname !== undefined) {
      this.pushClickHouseFilter(where, queryParams, 'hostname', params.hostname);
    }

    const text = resolveTextQuery(params);
    if (text) where.push(...compileTextQuery(text, queryParams));

    if (params.metadataFilters && params.metadataFilters.length > 0) {
      this.pushMetadataFilters(where, queryParams, params.metadataFilters);
    }

    const exclude = params.exclude;
    if (exclude) {
      for (const column of ['service', 'level', 'hostname'] as const) {
        const values = exclude[column];
        if (values === undefined || values.length === 0) continue;
        const name = `p_ex_${column}`;
        where.push(`${column} NOT IN {${name}:Array(String)}`);
        queryParams[name] = [...values];
      }
    }

    if (params.expression) where.push(compileExpression(params.expression, queryParams));

    return { prewhere, where, queryParams };
  }

  /**
   * The count or the rows of a log sample. The windows are literal numbers
   * (hundreds of bound parameters would not fit in the request). Inside
   * indexHint they only let the (project_id, time) key skip granules; a row
   * is tested with two binary searches, not against every window.
   */
  translateLogSample(
    params: LogFilterParams,
    windows: SampleWindow[] | undefined,
    sample?: { size: number; seed: number },
  ): NativeQuery {
    const { prewhere, where, queryParams } = this.buildLogPredicates(params);
    if (windows) {
      const at = (ms: number): string => `fromUnixTimestamp64Milli(toInt64(${Math.trunc(ms)}))`;
      // Touching windows are one, so inside one the last start is past the last end.
      const merged: SampleWindow[] = [];
      for (const w of windows) {
        const last = merged[merged.length - 1];
        if (last && w.from <= last.to) last.to = w.to;
        else merged.push({ ...w });
      }
      const edges = (of: (w: SampleWindow) => number): string =>
        `CAST([0, ${merged.map((w) => Math.trunc(of(w))).join(', ')}], 'Array(Int64)')`;
      const ms = 'toUnixTimestamp64Milli(time)';
      prewhere.push(`indexHint(${merged.map((w) => `(time >= ${at(w.from)} AND time < ${at(w.to)})`).join(' OR ')})`);
      prewhere.push(`roundDown(${ms}, ${edges((w) => w.from)}) > roundDown(${ms}, ${edges((w) => w.to)})`);
    }
    const filtered =
      `FROM ${this.tableName}${prewhere.length > 0 ? ` PREWHERE ${prewhere.join(' AND ')}` : ''}` +
      `${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''}`;
    if (!sample) return { query: `SELECT count() AS count ${filtered}`, parameters: [queryParams] };
    queryParams.p_at = sampleOrderAt(sample.seed);
    queryParams.p_size = sample.size;
    queryParams.p_chars = LOG_SAMPLE_MESSAGE_CHARS;
    return {
      query:
        'SELECT id, toUnixTimestamp64Milli(time) AS time_ms, service, level, ' +
        // Not `AS message`: the alias would replace the column in WHERE.
        `substringUTF8(message, 1, {p_chars:UInt32}) AS excerpt ${filtered} ` +
        // The id rotated: the same order as the other engines.
        'ORDER BY concat(substring(toString(id), {p_at:UInt8} + 1), substring(toString(id), 1, {p_at:UInt8})) ' +
        'LIMIT {p_size:UInt32}',
      parameters: [queryParams],
    };
  }

  translateQuery(params: QueryParams): NativeQuery {
    this.validatePagination(params.limit, params.offset);

    const { prewhere, where: conditions, queryParams } = this.buildLogPredicates(params);

    if (params.cursor) {
      try {
        const decoded = Buffer.from(params.cursor, 'base64').toString('utf-8');
        const commaIdx = decoded.indexOf(',');
        if (commaIdx > 0) {
          const cursorTime = decoded.slice(0, commaIdx);
          const cursorId = decoded.slice(commaIdx + 1);
          const parsedTime = new Date(cursorTime);
          if (cursorId && !isNaN(parsedTime.getTime())) {
            conditions.push(`(time, id) < ({p_cursor_time:DateTime64(3)}, {p_cursor_id:UUID})`);
            queryParams.p_cursor_time = toDateTime64(parsedTime);
            queryParams.p_cursor_id = cursorId;
          }
        }
      } catch {
        // invalid cursor - skip
      }
    }

    const prewhereClause = prewhere.length > 0 ? ` PREWHERE ${prewhere.join(' AND ')}` : '';
    const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    const limit = params.limit ?? 50;
    const offset = params.offset ?? 0;
    const sortOrder = params.sortOrder === 'asc' ? 'ASC' : 'DESC';
    const order = `ORDER BY time ${sortOrder}, id ${sortOrder}`;

    // Two phases: pick the page's (time, id) keys reading only the key and
    // filter columns, then read whole rows for those keys alone. A single
    // `SELECT *` sorted with LIMIT materializes every column (metadata can be
    // tens of KB per row) of each row it sorts, on ClickHouse versions
    // without lazy materialization.
    let keys = `SELECT time, id FROM ${this.tableName}${prewhereClause}${whereClause} ${order} LIMIT {p_limit:UInt32}`;
    queryParams.p_limit = limit + 1;

    if (offset > 0) {
      keys += ` OFFSET {p_offset:UInt32}`;
      queryParams.p_offset = offset;
    }

    const query =
      `SELECT * FROM ${this.tableName} PREWHERE ${[...prewhere, `(time, id) IN (${keys})`].join(' AND ')} ` +
      `${order} LIMIT {p_limit:UInt32}`;

    return { query, parameters: [queryParams], metadata: { limit } };
  }

  translateAggregate(params: AggregateParams): NativeQuery {
    const prewhere: string[] = [];
    const conditions: string[] = [];
    const queryParams: Record<string, unknown> = {};

    const interval = INTERVAL_MAP[params.interval];

    if (params.projectId !== GLOBAL_SCOPE) {
      this.pushClickHouseFilter(prewhere, queryParams, 'project_id', params.projectId);
    }

    prewhere.push(`time >= {p_from:DateTime64(3)}`);
    queryParams.p_from = toDateTime64(params.from);
    prewhere.push(`time <= {p_to:DateTime64(3)}`);
    queryParams.p_to = toDateTime64(params.to);

    if (params.service !== undefined) {
      this.pushClickHouseFilter(conditions, queryParams, 'service', params.service);
    }

    const prewhereClause = prewhere.length > 0 ? ` PREWHERE ${prewhere.join(' AND ')}` : '';
    const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';

    const query = `SELECT toStartOfInterval(time, INTERVAL ${interval}) AS bucket, level, count() AS total FROM ${this.tableName}${prewhereClause}${whereClause} GROUP BY bucket, level ORDER BY bucket ASC`;

    return { query, parameters: [queryParams] };
  }

  /**
   * Top values per facet field over a bounded sample (big projects): the
   * newest `scanLimit` logs of each project in the window, so each branch
   * reads the (project_id, time) key in order and stops at the limit, then
   * the filters, then the newest `sampleSize` of those. Each sampled log
   * becomes one `(field index, text value)` pair per field (the index is the
   * position in `fields`, never user text) plus a `(fields.length, '1')` pair
   * that counts the sample; empty and missing values drop out. The window sum
   * runs before LIMIT BY, so `total` counts every present value of the field.
   */
  translateFacets(params: LogFacetsParams, limit: number): NativeQuery {
    // Filters (and the window again) for the scanned rows; with GLOBAL_SCOPE
    // the predicates carry no project condition and start with the window.
    const { prewhere, where, queryParams } = this.buildLogPredicates({ ...params, projectId: GLOBAL_SCOPE });
    const windowConds = prewhere.slice(0, 2);
    const filters = [...prewhere.slice(2), ...where];
    queryParams.p_scan = params.scanLimit ?? FACETS_SCAN_LIMIT;
    queryParams.p_sample = params.sampleSize ?? FACETS_SAMPLE_SIZE;
    queryParams.p_limit = limit;

    const order = 'ORDER BY time DESC, id DESC';
    const projects = params.projectId === GLOBAL_SCOPE
      ? [null]
      : [...new Set(Array.isArray(params.projectId) ? params.projectId : [params.projectId])];
    if (params.projectId !== GLOBAL_SCOPE) this.validateArrayFilter('project_id', params.projectId);
    const branches = projects.map((pid, i) => {
      const scope = [...windowConds];
      if (pid !== null) {
        scope.unshift(`project_id = {p_fp${i}:String}`);
        queryParams[`p_fp${i}`] = pid;
      }
      return `SELECT *, hostname FROM ${this.tableName} PREWHERE ${scope.join(' AND ')} ${order} LIMIT {p_scan:UInt64}`;
    });
    const scanned = branches.length === 1 ? branches[0] : branches.join(' UNION ALL ');
    // Two phases: the sample's (time, id) keys come from the key and filter
    // columns only (unused columns are pruned from the scan), then the facet
    // columns are read for those keys alone. Sorting the scan with metadata
    // attached materialized every scanned row's metadata (tens of KB each).
    const sampleKeys =
      `SELECT time, id FROM (${scanned})${filters.length > 0 ? ` WHERE ${filters.join(' AND ')}` : ''} ${order} LIMIT {p_sample:UInt64}`;
    const rowScope = [...windowConds];
    if (params.projectId !== GLOBAL_SCOPE) {
      rowScope.unshift(`project_id IN {p_fps:Array(String)}`);
      queryParams.p_fps = projects;
    }
    rowScope.push(`(time, id) IN (${sampleKeys})`);
    const sample = `SELECT level, service, hostname, metadata FROM ${this.tableName} PREWHERE ${rowScope.join(' AND ')}`;

    const pairs = params.fields.map((field, i) => `(${i}, ${this.facetValueExpr(field, i, queryParams)})`);
    pairs.push(`(${params.fields.length}, toNullable('1'))`);
    const query =
      `SELECT kv.1 AS f, kv.2 AS v, count() AS cnt, sum(count()) OVER (PARTITION BY f) AS total` +
      ` FROM (SELECT [${pairs.join(', ')}] AS kvs FROM (${sample}))` +
      ` ARRAY JOIN kvs AS kv` +
      ` WHERE v IS NOT NULL AND v != ''` +
      ` GROUP BY f, v ORDER BY f ASC, cnt DESC, v ASC LIMIT {p_limit:UInt32} BY f`;
    return { query, parameters: [queryParams] };
  }

  /** Nullable(String) text form of one facet field (scalar text for metadata keys). */
  private facetValueExpr(field: LogFacetField, index: number, queryParams: Record<string, unknown>): string {
    if ('builtin' in field) {
      switch (field.builtin) {
        case 'level':
          return 'toNullable(toString(level))';
        case 'service':
          return 'toNullable(toString(service))';
        case 'hostname':
          return 'toNullable(hostname)';
      }
      throw new RangeError(`Unknown facet field ${String((field as { builtin: unknown }).builtin)}`);
    }
    return chJsonScalarExpr('metadata', bindJsonKey(field.metadata, `p_fk${index}`, queryParams));
  }

  /**
   * Log volume per epoch-aligned bucket and level over the full log filter.
   * Missing buckets are zero-filled by the caller.
   */
  translateHistogram(params: LogHistogramParams): NativeQuery {
    const { prewhere, where, queryParams } = this.buildLogPredicates(params);
    queryParams.p_bms = params.bucketSeconds * 1000;
    const prewhereClause = prewhere.length > 0 ? ` PREWHERE ${prewhere.join(' AND ')}` : '';
    const whereClause = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
    const query = `SELECT intDiv(toUnixTimestamp64Milli(time), {p_bms:Int64}) * {p_bms:Int64} AS bucket_ms, level, count() AS n FROM ${this.tableName}${prewhereClause}${whereClause} GROUP BY bucket_ms, level`;
    return { query, parameters: [queryParams] };
  }

  /**
   * Log volume over whole minutes [minutes.from, minutes.to), written so the
   * proj_minute_volume aggregate projection answers it: every condition is on
   * a projection key (project_id, level, service, toStartOfMinute(time)), so
   * ClickHouse reads one row per minute, project, level and service instead
   * of the logs. Only for filters isVolumeOnlyFilter accepts. With
   * `bucketMs` it returns histogram rows (bucket_ms, level, n), else one
   * `count` row.
   */
  translateMinuteVolume(params: LogFilterParams, minutes: { from: Date; to: Date }, bucketMs?: number): NativeQuery {
    const conditions: string[] = [];
    const queryParams: Record<string, unknown> = {};
    if (params.projectId !== GLOBAL_SCOPE) this.pushClickHouseFilter(conditions, queryParams, 'project_id', params.projectId);
    if (params.service !== undefined) this.pushClickHouseFilter(conditions, queryParams, 'service', params.service);
    if (params.level !== undefined) this.pushClickHouseFilter(conditions, queryParams, 'level', params.level);
    for (const column of ['service', 'level'] as const) {
      const values = params.exclude?.[column];
      if (values === undefined || values.length === 0) continue;
      conditions.push(`${column} NOT IN {p_ex_${column}:Array(String)}`);
      queryParams[`p_ex_${column}`] = [...values];
    }
    conditions.push('toStartOfMinute(time) >= {p_mfrom:DateTime64(3)}', 'toStartOfMinute(time) < {p_mto:DateTime64(3)}');
    queryParams.p_mfrom = toDateTime64(minutes.from);
    queryParams.p_mto = toDateTime64(minutes.to);
    const where = conditions.join(' AND ');
    if (bucketMs === undefined) {
      return { query: `SELECT count() AS count FROM ${this.tableName} WHERE ${where}`, parameters: [queryParams] };
    }
    queryParams.p_bms = bucketMs;
    const query =
      `SELECT intDiv(toUnixTimestamp(m) * 1000, {p_bms:Int64}) * {p_bms:Int64} AS bucket_ms, level, sum(c) AS n FROM (` +
      `SELECT toStartOfMinute(time) AS m, level, count() AS c FROM ${this.tableName} WHERE ${where} GROUP BY m, level` +
      `) GROUP BY bucket_ms, level`;
    return { query, parameters: [queryParams] };
  }

  translateCount(params: CountParams): NativeQuery {
    const { prewhere, where: conditions, queryParams } = this.buildLogPredicates(params);

    const prewhereClause = prewhere.length > 0 ? ` PREWHERE ${prewhere.join(' AND ')}` : '';
    const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    const query = `SELECT count() AS count FROM ${this.tableName}${prewhereClause}${whereClause}`;
    return { query, parameters: [queryParams] };
  }

  translateDistinct(params: DistinctParams): NativeQuery {
    this.validateFieldName(params.field);
    this.validatePagination(params.limit);

    const prewhere: string[] = [];
    const conditions: string[] = [];
    const queryParams: Record<string, unknown> = {};

    if (params.projectId !== GLOBAL_SCOPE) {
      this.pushClickHouseFilter(prewhere, queryParams, 'project_id', params.projectId);
    }

    prewhere.push(`time ${params.fromExclusive ? '>' : '>='} {p_from:DateTime64(3)}`);
    queryParams.p_from = toDateTime64(params.from);
    prewhere.push(`time ${params.toExclusive ? '<' : '<='} {p_to:DateTime64(3)}`);
    queryParams.p_to = toDateTime64(params.to);

    if (params.service !== undefined) {
      this.pushClickHouseFilter(conditions, queryParams, 'service', params.service);
    }
    if (params.level !== undefined) {
      this.pushClickHouseFilter(conditions, queryParams, 'level', params.level);
    }
    if (params.hostname !== undefined) {
      this.validateArrayFilter('hostname', params.hostname);
      if (Array.isArray(params.hostname)) {
        conditions.push(`JSONExtractString(metadata, 'hostname') IN {p_hostname:Array(String)}`);
        queryParams.p_hostname = params.hostname;
      } else {
        conditions.push(`JSONExtractString(metadata, 'hostname') = {p_hostname:String}`);
        queryParams.p_hostname = params.hostname;
      }
    }

    const prewhereClause = prewhere.length > 0 ? ` PREWHERE ${prewhere.join(' AND ')}` : '';
    const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    const limitClause = params.limit ? ` LIMIT {p_limit:UInt32}` : '';
    if (params.limit) queryParams.p_limit = params.limit;

    let query: string;
    if (params.field === 'metadata.hostname') {
      // Use the materialized `hostname` column - pre-computed at ingest, no JSON parsing at query time.
      // Fast path: ClickHouse reads only the native string column, skipping the entire metadata blob.
      const fullWhere = [...conditions, `hostname != ''`];
      const whereAll = fullWhere.length > 0 ? ` WHERE ${fullWhere.join(' AND ')}` : '';
      query = `SELECT DISTINCT hostname AS value FROM ${this.tableName}${prewhereClause}${whereAll} ORDER BY value ASC${limitClause}`;
    } else if (params.field.startsWith('metadata.')) {
      // Other metadata fields: the scalar text of the resolved key (shared
      // candidates, literal key first), computed once in a subquery.
      const extract = chJsonScalarExpr('metadata', bindJsonKey(params.field.slice('metadata.'.length), 'p_fk', queryParams));
      query = `SELECT DISTINCT value FROM (SELECT ${extract} AS value FROM ${this.tableName}${prewhereClause}${whereClause}) WHERE value IS NOT NULL AND value != '' ORDER BY value ASC${limitClause}`;
    } else {
      const selectExpr = params.field;
      conditions.push(`${selectExpr} IS NOT NULL`);
      conditions.push(`${selectExpr} != ''`);
      const fullWhere = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
      query = `SELECT DISTINCT ${selectExpr} AS value FROM ${this.tableName}${prewhereClause}${fullWhere} ORDER BY value ASC${limitClause}`;
    }

    return { query, parameters: [queryParams] };
  }

  translateTopValues(params: TopValuesParams): NativeQuery {
    this.validateFieldName(params.field);
    this.validatePagination(params.limit);

    const prewhere: string[] = [];
    const conditions: string[] = [];
    const queryParams: Record<string, unknown> = {};

    if (params.projectId !== GLOBAL_SCOPE) {
      this.pushClickHouseFilter(prewhere, queryParams, 'project_id', params.projectId);
    }

    prewhere.push(`time ${params.fromExclusive ? '>' : '>='} {p_from:DateTime64(3)}`);
    queryParams.p_from = toDateTime64(params.from);
    prewhere.push(`time ${params.toExclusive ? '<' : '<='} {p_to:DateTime64(3)}`);
    queryParams.p_to = toDateTime64(params.to);

    if (params.service !== undefined) {
      this.pushClickHouseFilter(conditions, queryParams, 'service', params.service);
    }
    if (params.level !== undefined) {
      this.pushClickHouseFilter(conditions, queryParams, 'level', params.level);
    }
    if (params.hostname !== undefined) {
      this.validateArrayFilter('hostname', params.hostname);
      if (Array.isArray(params.hostname)) {
        conditions.push(`JSONExtractString(metadata, 'hostname') IN {p_hostname:Array(String)}`);
        queryParams.p_hostname = params.hostname;
      } else {
        conditions.push(`JSONExtractString(metadata, 'hostname') = {p_hostname:String}`);
        queryParams.p_hostname = params.hostname;
      }
    }

    // Metadata fields: the scalar text of the resolved key (shared candidates,
    // literal key first); numbers and booleans count by their text.
    const selectExpr = params.field.startsWith('metadata.')
      ? chJsonScalarExpr('metadata', bindJsonKey(params.field.slice('metadata.'.length), 'p_fk', queryParams))
      : params.field;

    conditions.push(`${selectExpr} IS NOT NULL`);
    conditions.push(`${selectExpr} != ''`);

    const prewhereClause = prewhere.length > 0 ? ` PREWHERE ${prewhere.join(' AND ')}` : '';
    const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    const lastSeenExpr = params.includeLastSeen ? ', max(time) AS last_seen' : '';
    let query = `SELECT ${selectExpr} AS value, count() AS count${lastSeenExpr} FROM ${this.tableName}${prewhereClause}${whereClause} GROUP BY value ORDER BY count DESC`;

    if (params.limit) {
      query += ` LIMIT {p_limit:UInt32}`;
      queryParams.p_limit = params.limit;
    }

    return { query, parameters: [queryParams] };
  }

  translateDelete(params: DeleteByTimeRangeParams): NativeQuery {
    const { where, queryParams } = this.translateDeleteCondition(params);
    return { query: `ALTER TABLE ${this.tableName} DELETE WHERE ${where}`, parameters: [queryParams] };
  }

  /** WHERE condition (without the keyword) of a time-range log delete, and its parameters. */
  translateDeleteCondition(params: DeleteByTimeRangeParams): { where: string; queryParams: Record<string, unknown> } {
    const conditions: string[] = [];
    const queryParams: Record<string, unknown> = {};

    if (Array.isArray(params.projectId)) {
      this.validateArrayFilter('project_id', params.projectId);
      conditions.push(`project_id IN {p_project_id:Array(String)}`);
      queryParams.p_project_id = params.projectId;
    } else {
      conditions.push(`project_id = {p_project_id:String}`);
      queryParams.p_project_id = params.projectId;
    }

    // Without `from` no lower bound: the time parameters stop at 1970, rows before it go too.
    if (params.from) {
      conditions.push(`time >= {p_from:DateTime64(3)}`);
      queryParams.p_from = toDateTime64(params.from);
    }
    conditions.push(`time < {p_to:DateTime64(3)}`);
    queryParams.p_to = toDateTime64(params.to);

    if (params.service !== undefined) {
      this.pushClickHouseFilter(conditions, queryParams, 'service', params.service);
    }
    if (params.level !== undefined) {
      this.pushClickHouseFilter(conditions, queryParams, 'level', params.level);
    }

    return { where: conditions.join(' AND '), queryParams };
  }

  /**
   * Metadata filters over the JSON `metadata` column, through the shared key
   * resolver (literal key, then nested path) and scalar text comparison.
   */
  private pushMetadataFilters(
    conditions: string[],
    queryParams: Record<string, unknown>,
    filters: MetadataFilter[],
  ): void {
    conditions.push(...compileJsonFilters(filters, 'metadata', queryParams, 'p_mf'));
  }

  private pushClickHouseFilter(
    conditions: string[],
    queryParams: Record<string, unknown>,
    column: string,
    value: string | string[],
  ): void {
    this.validateArrayFilter(column, value);
    const paramName = `p_${column}`;
    if (Array.isArray(value)) {
      conditions.push(`${column} IN {${paramName}:Array(String)}`);
      queryParams[paramName] = value;
    } else {
      conditions.push(`${column} = {${paramName}:String}`);
      queryParams[paramName] = value;
    }
  }
}
