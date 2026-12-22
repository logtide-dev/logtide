// ============================================================================
// ClickHouse log analytics (plan S7, S8, S9, S14)
// ============================================================================
// Histogram and facet SQL lives in ClickHouseQueryTranslator (it reuses the
// log filter); key discovery and session SQL lives here. The pure functions
// turn grouped rows into the contract shapes through the shared helpers, so
// zero filling, ordering and cursors match every other engine. 64-bit
// integers arrive as strings in JSONEachRow, hence `Number()`.

import { buildFacet, encodeSessionCursor, zeroFillHistogram } from '../../core/aggregation-helpers.js';
import { DISCOVER_DEFAULT_DEPTH, DISCOVER_DEFAULT_SAMPLE_SIZE, DISCOVER_MAX_KEYS } from '../../core/constants.js';
import { minuteRanges } from '../../core/log-volume.js';
import type { NormalizedServiceActivity } from '../../core/normalize.js';
import type { NativeQuery } from '../../core/query-translator.js';
import type {
  DiscoverMetadataKeysParams,
  HasSessionsParams,
  ListSessionsParams,
  ListSessionsResult,
  LogFacetField,
  LogFacetsResult,
  LogHistogramParams,
  LogHistogramResult,
  LogLevel,
  MetadataKeyOccurrence,
  SessionSummary,
} from '../../core/types.js';
import { toDateTime64 } from './query-translator.js';

/** Builds the zero-filled histogram from `translateHistogram` rows (`bucket_ms`, `level`, `n`). */
export function assembleHistogram(
  params: Pick<LogHistogramParams, 'from' | 'to' | 'toExclusive' | 'bucketSeconds'>,
  rows: Record<string, unknown>[],
): LogHistogramResult {
  return zeroFillHistogram(
    params,
    rows.map((row) => ({
      time: new Date(Number(row.bucket_ms)),
      level: String(row.level) as LogLevel,
      count: Number(row.n),
    })),
  );
}

/**
 * Builds one facet per requested field, in request order, from
 * `translateFacets` rows (`f` field index, `v` value, `cnt` count, `total`
 * present values of the field). A field without rows has no values.
 */
export function assembleFacets(
  fields: LogFacetField[],
  rows: Record<string, unknown>[],
  limit: number,
): LogFacetsResult {
  const top = fields.map(() => [] as { value: string; count: number }[]);
  const totals = fields.map(() => 0);
  let sampleSize = 0;
  for (const row of rows) {
    const index = Number(row.f);
    // The pair after the last field counts the sampled logs.
    if (index === fields.length) {
      sampleSize = Number(row.cnt);
      continue;
    }
    if (!Number.isInteger(index) || index < 0 || index > fields.length) continue;
    top[index].push({ value: String(row.v), count: Number(row.cnt) });
    totals[index] = Number(row.total);
  }
  return { facets: fields.map((field, i) => buildFacet(field, top[i], totals[i], limit)), sampleSize };
}

/** The distinct keys of a JSON column: a top-level key, or `parent.child` per child when its value is an object. */
export function jsonKeysExpr(column: 'metadata' | 'attributes' | 'resource_attributes'): string {
  return (
    `arrayDistinct(arrayFlatten(arrayMap(kv -> if(JSONType(kv.2) = 'Object', ` +
    `arrayMap(c -> concat(kv.1, '.', c), JSONExtractKeys(kv.2)), ` +
    `[kv.1]), JSONExtractKeysAndValuesRaw(${column}))))`
  );
}

/** Dotted paths of the JSON object in `source`, from `level` down to `depth` levels. */
function jsonPaths(source: string, level: number, depth: number): string {
  if (level >= depth) return `JSONExtractKeys(${source})`;
  const kv = `kv${level}`;
  return (
    `arrayFlatten(arrayMap(${kv} -> if(JSONType(${kv}.2) = 'Object', ` +
    `arrayMap(c${level} -> concat(${kv}.1, '.', c${level}), ${jsonPaths(`${kv}.2`, level + 1, depth)}), ` +
    `[${kv}.1]), JSONExtractKeysAndValuesRaw(${source})))`
  );
}

/**
 * Metadata keys of the newest `sampleSize` logs of the projects in range
 * (plan S9, Wave D ruling C4): a top-level key whose value is an object
 * counts as `parent.child` for each child (child names with a dot included,
 * conformance D05), any other top-level key counts as itself. One occurrence
 * per log and key; occurrences desc, then key in byte order, at most
 * DISCOVER_MAX_KEYS keys.
 */
export function translateDiscoverKeys(params: DiscoverMetadataKeysParams, tableName = 'logs'): NativeQuery {
  const projects = [...new Set(Array.isArray(params.projectId) ? params.projectId : [params.projectId])];
  const queryParams: Record<string, unknown> = {
    p_from: toDateTime64(params.from),
    p_to: toDateTime64(params.to),
    p_n: params.sampleSize ?? DISCOVER_DEFAULT_SAMPLE_SIZE,
  };
  // One branch per project with an equality on project_id: only then does
  // ClickHouse read the (project_id, time) key in order and stop after p_n
  // rows; an IN list reads and sorts the metadata of the whole window.
  let service = '';
  if (params.service !== undefined) {
    queryParams.p_service = [params.service].flat();
    service = ' AND service IN {p_service:Array(String)}';
  }
  let minutes = '';
  if (params.minutes !== undefined) {
    const ranges = minuteRanges(params.minutes).map((range, i) => {
      queryParams[`p_mf${i}`] = toDateTime64(range.from);
      queryParams[`p_mt${i}`] = toDateTime64(range.to);
      return `(time >= {p_mf${i}:DateTime64(3)} AND time < {p_mt${i}:DateTime64(3)})`;
    });
    minutes = ` AND (${ranges.join(' OR ') || '0'})`;
  }
  const branches = projects.map((pid, i) => {
    queryParams[`p_pid${i}`] = pid;
    return `SELECT metadata, time FROM ${tableName} PREWHERE project_id = {p_pid${i}:String}` +
      ` AND time >= {p_from:DateTime64(3)} AND time <= {p_to:DateTime64(3)}${minutes}${service} ORDER BY time DESC LIMIT {p_n:UInt32}`;
  });
  const depth = params.depth ?? DISCOVER_DEFAULT_DEPTH;
  const keys = depth === DISCOVER_DEFAULT_DEPTH
    ? jsonKeysExpr('metadata')
    : `arrayDistinct(${jsonPaths('metadata', 1, depth)})`;
  const sample = branches.length === 1
    ? branches[0]
    : `SELECT metadata FROM (${branches.join(' UNION ALL ')}) ORDER BY time DESC LIMIT {p_n:UInt32}`;
  const query =
    `SELECT key, count() AS occurrences FROM (SELECT ${keys} AS keys FROM (${sample}))` +
    ` ARRAY JOIN keys AS key GROUP BY key ORDER BY occurrences DESC, key ASC LIMIT ${DISCOVER_MAX_KEYS}`;
  return { query, parameters: [queryParams] };
}

/**
 * The newest minutes of every service, answered by proj_minute_volume: every
 * condition and every group is a key of that projection, so ClickHouse reads
 * one row per minute, project, level and service instead of the logs.
 */
export function translateServiceActivity(params: NormalizedServiceActivity, tableName = 'logs'): NativeQuery {
  return {
    query:
      `SELECT service, toUnixTimestamp(m) AS minute FROM (` +
      `SELECT service, toStartOfMinute(time) AS m, count() AS c FROM ${tableName} ` +
      `WHERE project_id IN {p_pids:Array(String)} AND toStartOfMinute(time) >= {p_from:DateTime64(3)} AND toStartOfMinute(time) < {p_to:DateTime64(3)} ` +
      `GROUP BY service, m) WHERE service != '' ORDER BY m DESC, service ASC LIMIT {p_n:UInt32} BY service LIMIT {p_rows:UInt32}`,
    parameters: [{
      p_pids: params.projects,
      p_from: toDateTime64(params.from),
      p_to: toDateTime64(params.to),
      p_n: params.minutes,
      p_rows: params.minutes * params.limit,
    }],
  };
}

/** `translateDiscoverKeys` rows to the contract shape. */
export function assembleMetadataKeys(rows: Record<string, unknown>[]): MetadataKeyOccurrence[] {
  return rows.map((row) => ({ key: String(row.key), occurrences: Number(row.occurrences) }));
}

// ----------------------------------------------------------------------------
// Sessions (plan S14)
// ----------------------------------------------------------------------------

/** Project and window (primary key) in PREWHERE; a non-empty session id in WHERE. */
function sessionScope(
  params: Pick<ListSessionsParams, 'projectId' | 'from' | 'to'>,
  queryParams: Record<string, unknown>,
  tableName: string,
): string {
  queryParams.p_pid = params.projectId;
  queryParams.p_from = toDateTime64(params.from);
  queryParams.p_to = toDateTime64(params.to);
  const project = Array.isArray(params.projectId) ? 'project_id IN {p_pid:Array(String)}' : 'project_id = {p_pid:String}';
  return (
    `FROM ${tableName} PREWHERE ${project} AND time >= {p_from:DateTime64(3)} AND time <= {p_to:DateTime64(3)}` +
    ` WHERE session_id IS NOT NULL AND session_id != ''`
  );
}

/**
 * One row per session over the filtered events (the service filter applies
 * before grouping), most recent last event first, session id byte order on
 * ties; `limit` rows plus one to detect a next page. Times come back as epoch
 * milliseconds, so the cursor compares at millisecond precision. The service
 * alias is `min_service`: an alias named `service` would shadow the column
 * in WHERE. With a list of projects the rows are grouped by (project, session
 * id) and ties on the session id break by project id; one project reads
 * exactly as before.
 */
export function translateListSessions(
  params: Pick<ListSessionsParams, 'projectId' | 'from' | 'to' | 'service'>,
  limit: number,
  cursor: { lastEvent: Date; sessionId: string; projectId: string } | null,
  tableName = 'logs',
): NativeQuery {
  const multi = Array.isArray(params.projectId);
  const queryParams: Record<string, unknown> = {};
  let scope = sessionScope(params, queryParams, tableName);
  if (params.service !== undefined) {
    scope += ' AND service = {p_service:String}';
    queryParams.p_service = params.service;
  }
  let having = '';
  if (cursor && multi) {
    having =
      ' HAVING last_ms < {p_cms:Int64} OR (last_ms = {p_cms:Int64} AND (session_id > {p_csid:String}' +
      ' OR (session_id = {p_csid:String} AND toString(project_id) > {p_cpid:String})))';
    queryParams.p_cms = cursor.lastEvent.getTime();
    queryParams.p_csid = cursor.sessionId;
    queryParams.p_cpid = cursor.projectId;
  } else if (cursor) {
    having = ' HAVING last_ms < {p_cms:Int64} OR (last_ms = {p_cms:Int64} AND session_id > {p_csid:String})';
    queryParams.p_cms = cursor.lastEvent.getTime();
    queryParams.p_csid = cursor.sessionId;
  }
  queryParams.p_limit = limit + 1;
  const query =
    `SELECT ${multi ? 'toString(project_id) AS pid, ' : ''}session_id, min(toString(service)) AS min_service,` +
    ` toUnixTimestamp64Milli(min(time)) AS first_ms, toUnixTimestamp64Milli(max(time)) AS last_ms,` +
    ` count() AS event_count, countIf(level IN ('error', 'critical')) AS error_count` +
    ` ${scope} GROUP BY ${multi ? 'project_id, ' : ''}session_id${having}` +
    ` ORDER BY last_ms DESC, session_id ASC${multi ? ', pid ASC' : ''} LIMIT {p_limit:UInt32}`;
  return { query, parameters: [queryParams] };
}

/** Whether the project has an event with a non-empty session id in the window. */
export function translateHasSessions(params: HasSessionsParams, tableName = 'logs'): NativeQuery {
  const queryParams: Record<string, unknown> = {};
  return { query: `SELECT 1 ${sessionScope(params, queryParams, tableName)} LIMIT 1`, parameters: [queryParams] };
}

/**
 * `translateListSessions` rows (at most `limit + 1`) to one page with its next
 * cursor; `projectId` is the scope the rows were read for (a single project's
 * rows carry no project column).
 */
export function assembleSessions(rows: Record<string, unknown>[], limit: number, projectId: string | string[]): ListSessionsResult {
  const single = Array.isArray(projectId) ? null : projectId;
  const sessions: SessionSummary[] = rows.slice(0, limit).map((row) => ({
    projectId: single ?? String(row.pid),
    sessionId: String(row.session_id),
    service: String(row.min_service),
    firstEvent: new Date(Number(row.first_ms)),
    lastEvent: new Date(Number(row.last_ms)),
    eventCount: Number(row.event_count),
    errorCount: Number(row.error_count),
  }));
  if (rows.length <= limit || sessions.length === 0) return { sessions };
  const tail = sessions[sessions.length - 1];
  return { sessions, nextCursor: encodeSessionCursor(tail.lastEvent, tail.sessionId, tail.projectId) };
}
