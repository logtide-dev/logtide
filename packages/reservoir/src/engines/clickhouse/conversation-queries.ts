// ============================================================================
// ClickHouse conversation queries (1.9 conversations)
// ============================================================================
// The conversation rules of core/conversation.ts as SQL over `spans`: the id
// is the string `gen_ai.conversation.id` attribute (the literal key, as in
// the other engines; JSONExtractString alone would return the text of a
// number or a list, so the JSON type is checked), model calls are decided by `gen_ai.operation.name`, a
// token is a number or a string of digits within range. Every key, bound and
// value is a query parameter. `attributes` is one JSON string, so a span row
// is first rejected by a plain substring test of the quoted key, before any
// JSON is parsed; the rows left are read for the few keys needed, never
// returned.

import type { NativeQuery } from '../../core/query-translator.js';
import type { SpanConversationsScope, SpanConversationTurnsScope, SpanTokenUsageScope } from '../../core/normalize.js';
import {
  SPAN_AGGREGATE_TOTAL_GROUPS_CAP,
  SPAN_CONVERSATION_ATTRIBUTE,
  SPAN_CONVERSATION_CALL_OPERATIONS,
  SPAN_CONVERSATION_MAX_TOKEN_VALUE,
  SPAN_CONVERSATION_TOKEN_KEYS,
  SPAN_CACHE_TOKEN_KEYS,
  SPAN_MODEL_KEYS,
  SPAN_PROVIDER_KEYS,
  SPAN_TOKEN_USAGE_OPERATIONS,
  SPAN_UNPRICED_TOKEN_KEYS,
  SPAN_CONVERSATION_OPENING_CALLS,
} from '../../core/constants.js';
import type { SpanConversation, SpanConversationSummary, SpanConversationTurn, SpanModel, SpanModelsParams, SpanTokenUsage, SpanConversationOpening, SpanConversationOpeningsParams } from '../../core/types.js';
import { toDateTime64 } from './query-translator.js';
import { sortedProjectIds } from '../../core/aggregation-helpers.js';

/** The value of an attribute as a number: a JSON number, or a string of 1 to 16 digits; NULL for anything else. */
function numberOf(param: string): string {
  const raw = `JSONExtractRaw(attributes, {${param}:String})`;
  const text = `JSONExtractString(attributes, {${param}:String})`;
  return `if(startsWith(${raw}, '"'), if(match(${text}, '^[0-9]{1,16}$'), toFloat64OrNull(${text}), NULL), toFloat64OrNull(${raw}))`;
}

/** `n` when it is within the token range, else NULL. */
const usable = (n: string): string => `if(${n} >= 0 AND ${n} <= {p_max:Float64}, ${n}, NULL)`;

/**
 * The spans of the conversations read: id `cid`, trace, time, status, weight
 * `w`, `call` and the tokens `tin`, `tout` (0 when unreadable), over the
 * project, range and `extra` predicates.
 */
function spanSource(
  params: { projectId: string | string[]; from: Date; to: Date; service?: string[] },
  extra: string[],
  queryParams: Record<string, unknown>,
  withProject = false,
  matches: ConversationMatches = {},
): string {
  const multi = Array.isArray(params.projectId);
  queryParams.p_from = toDateTime64(params.from);
  queryParams.p_to = toDateTime64(params.to);
  queryParams.p_pid = params.projectId;
  queryParams.p_key = SPAN_CONVERSATION_ATTRIBUTE;
  queryParams.p_needle = JSON.stringify(SPAN_CONVERSATION_ATTRIBUTE);
  queryParams.p_op = 'gen_ai.operation.name';
  queryParams.p_calls = [...SPAN_CONVERSATION_CALL_OPERATIONS];
  queryParams.p_max = SPAN_CONVERSATION_MAX_TOKEN_VALUE;
  const keys = [...SPAN_CONVERSATION_TOKEN_KEYS.input, ...SPAN_CONVERSATION_TOKEN_KEYS.output];
  keys.forEach((key, i) => { queryParams[`p_tk${i}`] = key; });
  const where = [
    multi ? 'project_id IN {p_pid:Array(String)}' : 'project_id = {p_pid:String}',
    'time >= {p_from:DateTime64(3)}',
    'time <= {p_to:DateTime64(3)}',
    ...(params.service ? ['service_name IN {p_svc:Array(String)}'] : []),
    'position(attributes, {p_needle:String}) > 0',
    "cid != ''",
    ...extra,
  ];
  if (params.service) queryParams.p_svc = params.service;
  const side = (from: number): string => `coalesce(${usable(`n${from}`)}, ${usable(`n${from + 1}`)}, 0)`;
  // What a filter asks a span of the conversation to be: one column per filter, read by HAVING.
  const flags: { name: string; sql: string }[] = [];
  if (matches.hasService) {
    queryParams.p_has_svc = matches.hasService;
    flags.push({ name: 'has_service', sql: 'service_name IN {p_has_svc:Array(String)}' });
  }
  if (matches.model !== undefined) {
    queryParams.p_model = matches.model;
    queryParams.p_billed_ops = [...SPAN_TOKEN_USAGE_OPERATIONS];
    flags.push({
      name: 'has_model',
      sql: `JSONExtractString(attributes, {p_op:String}) IN {p_billed_ops:Array(String)} AND ${nameOf(SPAN_MODEL_KEYS, 'p_fm', queryParams)} = {p_model:String}`,
    });
  }
  const pid = withProject ? 'pid, ' : '';
  const pidColumn = withProject ? 'toString(project_id) AS pid, ' : '';
  return (
    `SELECT cid, ${pid}trace_id, time, status_code, w, call, ` +
    `${side(0)} AS tin, ${side(2)} AS tout${flags.map((x) => `, ${x.name}`).join('')} FROM (` +
    `SELECT if(JSONType(attributes, {p_key:String}) = 'String', JSONExtractString(attributes, {p_key:String}), '') AS cid, ${pidColumn}trace_id, time, status_code, sample_weight AS w,` +
    ' JSONExtractString(attributes, {p_op:String}) IN {p_calls:Array(String)} AS call,' +
    ` ${keys.map((_, i) => `${numberOf(`p_tk${i}`)} AS n${i}`).join(', ')}${flags.map((x) => `, ${x.sql} AS ${x.name}`).join('')}` +
    ` FROM spans WHERE ${where.join(' AND ')})`
  );
}

type ConversationMatches = Pick<SpanConversationsScope, 'hasService' | 'model' | 'hasErrors'>;

/** The conversations the filters keep, over the grouped spans of spanSource. */
function having(matches: ConversationMatches): string {
  const conditions = [
    ...(matches.hasService ? ['countIf(has_service) > 0'] : []),
    ...(matches.model !== undefined ? ['countIf(has_model) > 0'] : []),
    ...(matches.hasErrors ? ["countIf(status_code = 'ERROR') > 0"] : []),
  ];
  return conditions.length > 0 ? ` HAVING ${conditions.join(' AND ')}` : '';
}

/** The aggregates every conversation and turn row carries. */
const TOTALS =
  'countIf(call) AS calls, sumIf(tin, call) AS input_tokens, sumIf(tout, call) AS output_tokens,' +
  " countIf(status_code = 'ERROR') AS errors, max(w) > 1 AS sampled";

const CONVERSATION_ORDER: Record<SpanConversationsScope['sortBy'], string> = {
  lastAt: 'last_ms',
  turns: 'turns',
  calls: 'calls',
  tokens: 'input_tokens + output_tokens',
  errors: 'errors',
};

/**
 * getSpanConversations: `list`, the conversations ordered by the sort key,
 * then the id (String compares bytes), paged; `total`, the groups up to
 * SPAN_AGGREGATE_TOTAL_GROUPS_CAP.
 */
export function spanConversationsSql(params: SpanConversationsScope): { list: NativeQuery; total: NativeQuery } {
  // A list of projects: one conversation per id across them, a turn per (project, trace).
  const multi = Array.isArray(params.projectId);
  const queryParams: Record<string, unknown> = {};
  if (params.search) queryParams.p_search = params.search;
  const extra = params.search ? ['positionCaseInsensitiveUTF8(cid, {p_search:String}) > 0'] : [];
  const source = spanSource(params, extra, queryParams, false, params);
  const listSource = multi ? spanSource(params, extra, queryParams, true, params) : source;
  const direction = params.sortOrder === 'asc' ? 'ASC' : 'DESC';
  const perConversation = multi
    ? `uniqExact(pid, trace_id) AS turns, ${TOTALS}, toUnixTimestamp64Milli(min(time)) AS first_ms,` +
      ' toUnixTimestamp64Milli(max(time)) AS last_ms, argMin(trace_id, (time, trace_id, pid)) AS first_trace,' +
      ' argMin(pid, (time, trace_id, pid)) AS first_project, groupUniqArray(pid) AS project_ids'
    : `uniqExact(trace_id) AS turns, ${TOTALS}, toUnixTimestamp64Milli(min(time)) AS first_ms,` +
      ' toUnixTimestamp64Milli(max(time)) AS last_ms, argMin(trace_id, (time, trace_id)) AS first_trace';
  return {
    list: {
      query:
        `SELECT cid, ${perConversation}` +
        ` FROM (${listSource}) GROUP BY cid${having(params)} ORDER BY ${CONVERSATION_ORDER[params.sortBy]} ${direction}, cid ASC` +
        ' LIMIT {p_limit:UInt32} OFFSET {p_offset:UInt32}',
      parameters: [{ ...queryParams, p_limit: params.limit, p_offset: params.offset }],
    },
    total: {
      query: `SELECT count() AS n FROM (SELECT cid FROM (${source}) GROUP BY cid${having(params)} LIMIT {p_cap:UInt32})`,
      parameters: [{ ...queryParams, p_cap: SPAN_AGGREGATE_TOTAL_GROUPS_CAP }],
    },
  };
}

/** One list row as a conversation; `projectId` is the scope read (a single project's rows carry no project columns). */
export function toSpanConversation(row: Record<string, unknown>, projectId: string | string[]): SpanConversation {
  const single = Array.isArray(projectId) ? null : projectId;
  return {
    id: String(row.cid),
    turns: Number(row.turns),
    calls: Number(row.calls),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    errors: Number(row.errors),
    firstAt: new Date(Number(row.first_ms)),
    lastAt: new Date(Number(row.last_ms)),
    firstTraceId: String(row.first_trace),
    firstProjectId: single ?? String(row.first_project),
    projectIds: single !== null ? [single] : sortedProjectIds(row.project_ids),
    sampled: Number(row.sampled) === 1,
  };
}

/**
 * getSpanConversationTurns: `turns`, the last `limit` traces of the
 * conversation (newest first inside, ascending out), and `total`, the summary
 * of all of them in one pass. With a list of projects a turn is a (project,
 * trace), ties on the trace broken by project id.
 */
export function spanConversationTurnsSql(params: SpanConversationTurnsScope): { turns: NativeQuery; total: NativeQuery } {
  const multi = Array.isArray(params.projectId);
  const queryParams: Record<string, unknown> = { p_conv: params.conversationId };
  const source = spanSource(params, ['cid = {p_conv:String}'], queryParams, multi);
  return {
    turns: {
      query: multi
        ? `SELECT * FROM (SELECT pid, trace_id, toUnixTimestamp64Milli(min(time)) AS started_ms, ${TOTALS} FROM (${source})` +
          ' GROUP BY pid, trace_id ORDER BY started_ms DESC, trace_id DESC, pid DESC LIMIT {p_limit:UInt32})' +
          ' ORDER BY started_ms ASC, trace_id ASC, pid ASC'
        : `SELECT * FROM (SELECT trace_id, toUnixTimestamp64Milli(min(time)) AS started_ms, ${TOTALS} FROM (${source})` +
          ' GROUP BY trace_id ORDER BY started_ms DESC, trace_id DESC LIMIT {p_limit:UInt32}) ORDER BY started_ms ASC, trace_id ASC',
      parameters: [{ ...queryParams, p_limit: params.limit }],
    },
    total: {
      query:
        `SELECT uniqExact(${multi ? 'pid, trace_id' : 'trace_id'}) AS turns, ${TOTALS}, toUnixTimestamp64Milli(min(time)) AS first_ms,` +
        ` toUnixTimestamp64Milli(max(time)) AS last_ms FROM (${source})`,
      parameters: [queryParams],
    },
  };
}

/** One turns row as a turn; `projectId` is the scope read. */
export function toSpanConversationTurn(row: Record<string, unknown>, projectId: string | string[]): SpanConversationTurn {
  return {
    projectId: Array.isArray(projectId) ? String(row.pid) : projectId,
    traceId: String(row.trace_id),
    startedAt: new Date(Number(row.started_ms)),
    calls: Number(row.calls),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    errors: Number(row.errors),
    sampled: Number(row.sampled) === 1,
  };
}

/** The summary row of a conversation; null when it has no span (the read still returns one row of zeros). */
export function toSpanConversationSummary(row: Record<string, unknown> | undefined): SpanConversationSummary | null {
  if (!row || Number(row.turns) === 0) return null;
  return {
    turns: Number(row.turns),
    calls: Number(row.calls),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    errors: Number(row.errors),
    firstAt: new Date(Number(row.first_ms)),
    lastAt: new Date(Number(row.last_ms)),
    sampled: Number(row.sampled) === 1,
  };
}

/** The first of the keys holding a non-empty JSON string, '' when none does. */
function nameOf(keys: readonly string[], prefix: string, queryParams: Record<string, unknown>): string {
  const values = keys.map((key, i) => {
    const param = `${prefix}${i}`;
    queryParams[param] = key;
    return `if(JSONType(attributes, {${param}:String}) = 'String', JSONExtractString(attributes, {${param}:String}), '')`;
  });
  return values.reduceRight((rest, value) => `if(${value} != '', ${value}, ${rest})`);
}

/** getSpanTokenUsage: one pass over the billed spans of the named conversations. */
export function spanTokenUsageSql(params: SpanTokenUsageScope): NativeQuery {
  const queryParams: Record<string, unknown> = {
    p_pid: params.projectId,
    p_from: toDateTime64(params.from),
    p_to: toDateTime64(params.to),
    p_key: SPAN_CONVERSATION_ATTRIBUTE,
    p_needle: JSON.stringify(SPAN_CONVERSATION_ATTRIBUTE),
    p_op: 'gen_ai.operation.name',
    p_billed: [...SPAN_TOKEN_USAGE_OPERATIONS],
    p_ids: params.conversationIds,
    p_max: SPAN_CONVERSATION_MAX_TOKEN_VALUE,
    p_thr: params.contextThresholds,
  };
  if (params.service) queryParams.p_svc = params.service;
  const numbers: string[] = [];
  /** The first usable value of the keys, NULL when none is. */
  const first = (keys: readonly string[]): string => {
    const values = keys.map((key) => {
      const i = numbers.length;
      queryParams[`p_uk${i}`] = key;
      numbers.push(`${numberOf(`p_uk${i}`)} AS n${i}`);
      return usable(`n${i}`);
    });
    return values.length === 1 ? values[0] : `coalesce(${values.join(', ')})`;
  };
  const tin = first(SPAN_CONVERSATION_TOKEN_KEYS.input);
  const tout = first(SPAN_CONVERSATION_TOKEN_KEYS.output);
  const cr = first(SPAN_CACHE_TOKEN_KEYS.read);
  const cw = first(SPAN_CACHE_TOKEN_KEYS.write);
  const unpriced = SPAN_UNPRICED_TOKEN_KEYS.map((key) => `ifNull(${first([key])} > 0, 0)`).join(' OR ');
  const model = nameOf(SPAN_MODEL_KEYS, 'p_mk', queryParams);
  const provider = nameOf(SPAN_PROVIDER_KEYS, 'p_prk', queryParams);
  const where = [
    Array.isArray(params.projectId) ? 'project_id IN {p_pid:Array(String)}' : 'project_id = {p_pid:String}',
    'time >= {p_from:DateTime64(3)}',
    'time <= {p_to:DateTime64(3)}',
    ...(params.service ? ['service_name IN {p_svc:Array(String)}'] : []),
    'position(attributes, {p_needle:String}) > 0',
    'cid IN {p_ids:Array(String)}',
    'operation IN {p_billed:Array(String)}',
  ];
  const inner =
    `SELECT if(JSONType(attributes, {p_key:String}) = 'String', JSONExtractString(attributes, {p_key:String}), '') AS cid,` +
    ` toString(project_id) AS pid, ${params.groupByTrace ? 'trace_id' : "''"} AS tid,` +
    ' JSONExtractString(attributes, {p_op:String}) AS operation,' +
    ` ${model} AS model, ${provider} AS provider, toString(toDate(time, 'UTC')) AS day,` +
    ` ${numbers.join(', ')} FROM spans WHERE ${where.join(' AND ')}`;
  const calls =
    `SELECT cid, pid, tid, model, provider, day, ${tin} AS tin, ${tout} AS tout,` +
    ` coalesce(${cr}, 0) AS cr, coalesce(${cw}, 0) AS cw, (${unpriced}) AS unpriced, operation = 'embeddings' AS embedding FROM (${inner})`;
  const query =
    'SELECT cid, pid, tid, model, provider, day, band, count() AS calls,' +
    ' sum(if(ifNull(cr + cw > tin, 0), coalesce(tin, 0), greatest(coalesce(tin, 0) - cr - cw, 0))) AS input_tokens, sum(coalesce(tout, 0)) AS output_tokens,' +
    ' sum(cr) AS cache_read, sum(cw) AS cache_write, countIf(unpriced) AS unpriced_calls, countIf(ifNull(cr + cw > tin, 0)) AS outside,' +
    ' countIf(isNull(tin) OR (isNull(tout) AND NOT embedding)) AS no_usage' +
    ` FROM (SELECT *, arrayCount(t -> coalesce(tin, 0) + if(ifNull(cr + cw > tin, 0), cr + cw, 0) > t, {p_thr:Array(Float64)}) AS band FROM (${calls}))` +
    ' GROUP BY cid, pid, tid, model, provider, day, band';
  return { query, parameters: [queryParams] };
}

/** getSpanModels: the models of the billed spans, in a conversation or not. */
export function spanModelsSql(params: SpanModelsParams): NativeQuery {
  const queryParams: Record<string, unknown> = {
    p_pid: params.projectId,
    p_from: toDateTime64(params.from),
    p_to: toDateTime64(params.to),
    p_op: 'gen_ai.operation.name',
    p_billed: [...SPAN_TOKEN_USAGE_OPERATIONS],
    p_needle: '.model"',
  };
  const model = nameOf(SPAN_MODEL_KEYS, 'p_mk', queryParams);
  const provider = nameOf(SPAN_PROVIDER_KEYS, 'p_prk', queryParams);
  const where = [
    Array.isArray(params.projectId) ? 'project_id IN {p_pid:Array(String)}' : 'project_id = {p_pid:String}',
    'time >= {p_from:DateTime64(3)}',
    'time <= {p_to:DateTime64(3)}',
    'position(attributes, {p_needle:String}) > 0',
    'JSONExtractString(attributes, {p_op:String}) IN {p_billed:Array(String)}',
  ];
  return {
    query:
      `SELECT provider, model, count() AS calls FROM (SELECT ${provider} AS provider, ${model} AS model FROM spans` +
      ` WHERE ${where.join(' AND ')}) WHERE model != '' GROUP BY provider, model`,
    parameters: [queryParams],
  };
}

/** One usage row; the engines name the columns alike. */
export function toSpanTokenUsage(row: Record<string, unknown>): SpanTokenUsage {
  return {
    conversationId: String(row.cid),
    projectId: String(row.pid),
    traceId: row.tid == null || row.tid === '' ? null : String(row.tid),
    model: row.model == null || row.model === '' ? null : String(row.model),
    provider: row.provider == null || row.provider === '' ? null : String(row.provider),
    day: String(row.day),
    contextBand: Number(row.band),
    calls: Number(row.calls),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    cacheReadTokens: Number(row.cache_read),
    cacheWriteTokens: Number(row.cache_write),
    hasUnpricedTokens: Number(row.unpriced_calls) > 0,
    callsWithoutUsage: Number(row.no_usage),
    cacheOutsideInput: Number(row.outside) > 0,
  };
}

export function toSpanModel(row: Record<string, unknown>): SpanModel {
  return {
    provider: row.provider == null || row.provider === '' ? null : String(row.provider),
    model: String(row.model),
    calls: Number(row.calls),
  };
}

/**
 * getSpanConversationOpenings: the first SPAN_CONVERSATION_OPENING_CALLS model
 * calls of each (project, conversation) in the named traces.
 */
export function spanConversationOpeningsSql(params: SpanConversationOpeningsParams): NativeQuery {
  const queryParams: Record<string, unknown> = {
    p_pid: params.projectId,
    p_from: toDateTime64(params.from),
    p_to: toDateTime64(params.to),
    p_traces: params.traceIds,
    p_key: SPAN_CONVERSATION_ATTRIBUTE,
    p_needle: JSON.stringify(SPAN_CONVERSATION_ATTRIBUTE),
    p_ids: params.conversationIds,
    p_op: 'gen_ai.operation.name',
    p_calls: [...SPAN_CONVERSATION_CALL_OPERATIONS],
    p_each: SPAN_CONVERSATION_OPENING_CALLS,
  };
  const where = [
    Array.isArray(params.projectId) ? 'project_id IN {p_pid:Array(String)}' : 'project_id = {p_pid:String}',
    'time >= {p_from:DateTime64(3)}',
    'time <= {p_to:DateTime64(3)}',
    'trace_id IN {p_traces:Array(String)}',
    'position(attributes, {p_needle:String}) > 0',
    'cid IN {p_ids:Array(String)}',
    'JSONExtractString(attributes, {p_op:String}) IN {p_calls:Array(String)}',
  ];
  return {
    query:
      `SELECT if(JSONType(attributes, {p_key:String}) = 'String', JSONExtractString(attributes, {p_key:String}), '') AS cid,` +
      ` toString(project_id) AS pid, trace_id, attributes, events FROM spans WHERE ${where.join(' AND ')}` +
      ' ORDER BY time, span_id LIMIT {p_each:UInt32} BY pid, cid',
    parameters: [queryParams],
  };
}

/** A JSON column as a value; absent when empty or unreadable. */
function parsed(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? undefined;
  if (value === '' || value === '{}' || value === '[]' || value === 'null') return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export function toSpanConversationOpening(row: Record<string, unknown>): SpanConversationOpening {
  return {
    conversationId: String(row.cid),
    projectId: String(row.pid),
    traceId: String(row.trace_id),
    attributes: parsed(row.attributes) as SpanConversationOpening['attributes'],
    events: parsed(row.events) as SpanConversationOpening['events'],
  };
}
