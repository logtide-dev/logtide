// ============================================================================
// TimescaleDB conversation queries (1.9 conversations)
// ============================================================================
// The conversation rules of core/conversation.ts as SQL over `spans`: the id
// is the string `gen_ai.conversation.id` attribute, model calls are decided by
// `gen_ai.operation.name`, a token is a number or a string of digits within
// range (read as numeric, so a bad string never raises). Keys, bounds and
// values are bound parameters; only the schema is interpolated.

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
import { sortedProjectIds } from '../../core/aggregation-helpers.js';

/** Binds values in order and hands out their `$n` placeholders. */
class Binder {
  readonly values: unknown[] = [];
  bind(value: unknown, cast = ''): string {
    this.values.push(value);
    return `$${this.values.length}${cast}`;
  }
}

/** A column name of a fixed attribute key, quoted; the keys are constants of this package, never input. */
function column(key: string): string {
  if (!/^[a-z0-9_.]+$/.test(key)) throw new Error('Unsupported attribute key');
  return `x."${key}"`;
}

/** A token from the jsonb value `v`: numeric, NULL when the value is not usable. */
function tokenExpr(v: string, max: string): string {
  const text = `(${v} #>> '{}')`;
  return (
    `CASE jsonb_typeof(${v})` +
    ` WHEN 'number' THEN CASE WHEN (${v})::numeric >= 0 AND (${v})::numeric <= ${max} THEN (${v})::numeric END` +
    ` WHEN 'string' THEN CASE WHEN ${text} ~ '^[0-9]{1,16}$' THEN CASE WHEN ${text}::numeric <= ${max} THEN ${text}::numeric END END` +
    ' END'
  );
}

const ATTRIBUTES = [
  SPAN_CONVERSATION_ATTRIBUTE,
  'gen_ai.operation.name',
  ...SPAN_CONVERSATION_TOKEN_KEYS.input,
  ...SPAN_CONVERSATION_TOKEN_KEYS.output,
];

/** The keys the token usage and the models reads take out of the attributes. */
const USAGE_ATTRIBUTES = [
  ...ATTRIBUTES,
  ...SPAN_CACHE_TOKEN_KEYS.read,
  ...SPAN_CACHE_TOKEN_KEYS.write,
  ...SPAN_UNPRICED_TOKEN_KEYS,
  ...SPAN_MODEL_KEYS,
  ...SPAN_PROVIDER_KEYS,
];

/** The first of the keys holding a non-empty string. */
const nameExpr = (keys: readonly string[]): string =>
  `COALESCE(${keys.map((k) => `NULLIF(CASE WHEN jsonb_typeof(${column(k)}) = 'string' THEN ${column(k)} #>> '{}' END, '')`).join(', ')})`;

const record = (keys: readonly string[]): string => `LATERAL jsonb_to_record(s.attributes) AS x(${keys.map((k) => `"${k}" jsonb`).join(', ')})`;

/**
 * The per-span columns every conversation read needs. The attributes of a
 * span can hold whole prompts, which Postgres stores out of line and
 * decompresses on every access; jsonb_to_record reads the few keys needed in
 * one pass (the `?` test keeps spans without the id from reaching it).
 */
function spanSource(schema: string, b: Binder, where: string[], idFilter: ((id: string) => string) | null, withProject = false, matches: ConversationMatches = {}): string {
  const key = b.bind(SPAN_CONVERSATION_ATTRIBUTE, '::text');
  const calls = b.bind([...SPAN_CONVERSATION_CALL_OPERATIONS], '::text[]');
  const max = b.bind(SPAN_CONVERSATION_MAX_TOKEN_VALUE, '::numeric');
  const id = column(SPAN_CONVERSATION_ATTRIBUTE);
  const side = (keys: readonly string[]): string => `COALESCE(${keys.map((k) => tokenExpr(column(k), max)).join(', ')}, 0)`;
  // What a filter asks a span of the conversation to be: one column per filter, read by HAVING.
  let flags = '';
  if (matches.hasService) flags += `, s.service_name = ANY(${b.bind(matches.hasService, '::text[]')}) AS has_service`;
  if (matches.model !== undefined) {
    const billed = b.bind([...SPAN_TOKEN_USAGE_OPERATIONS], '::text[]');
    flags +=
      `, COALESCE(${column('gen_ai.operation.name')} #>> '{}' = ANY(${billed}) AND (SELECT ${nameExpr(SPAN_MODEL_KEYS)}` +
      ` FROM ${record(SPAN_MODEL_KEYS)}) = ${b.bind(matches.model, '::text')}, false) AS has_model`;
  }
  const conditions = [
    ...where,
    `s.attributes ? ${key}`,
    `jsonb_typeof(${id}) = 'string'`,
    `${id} #>> '{}' <> ''`,
    ...(idFilter ? [idFilter(`(${id} #>> '{}')`)] : []),
  ];
  return (
    `SELECT ${id} #>> '{}' AS cid, ${withProject ? 's.project_id::text AS pid, ' : ''}s.trace_id, s.time, s.status_code, COALESCE(s.sample_weight, 1) AS w,` +
    ` COALESCE(${column('gen_ai.operation.name')} #>> '{}' = ANY(${calls}), false) AS call,` +
    ` ${side(SPAN_CONVERSATION_TOKEN_KEYS.input)} AS tin, ${side(SPAN_CONVERSATION_TOKEN_KEYS.output)} AS tout${flags}` +
    ` FROM ${schema}.spans s, LATERAL jsonb_to_record(s.attributes) AS x(${ATTRIBUTES.map((k) => `"${k}" jsonb`).join(', ')})` +
    ` WHERE ${conditions.join(' AND ')}`
  );
}

type ConversationMatches = Pick<SpanConversationsScope, 'hasService' | 'model' | 'hasErrors'>;

/** The conversations the filters keep, over the grouped spans of spanSource. */
function having(matches: ConversationMatches): string {
  const conditions = [
    ...(matches.hasService ? ['bool_or(has_service)'] : []),
    ...(matches.model !== undefined ? ['bool_or(has_model)'] : []),
    ...(matches.hasErrors ? ["bool_or(status_code = 'ERROR')"] : []),
  ];
  return conditions.length > 0 ? ` HAVING ${conditions.join(' AND ')}` : '';
}

/** The aggregates every conversation row and turn row carries. */
const TOTALS =
  'COUNT(*) FILTER (WHERE call)::bigint AS calls,' +
  ' COALESCE(SUM(tin) FILTER (WHERE call), 0)::float8 AS input_tokens,' +
  ' COALESCE(SUM(tout) FILTER (WHERE call), 0)::float8 AS output_tokens,' +
  " COUNT(*) FILTER (WHERE status_code = 'ERROR')::bigint AS errors," +
  ' MAX(w) > 1 AS sampled';

/** Order keys over the grouped columns `turns`, `input_tokens`, `output_tokens`, `errors` and `last_at`. */
const CONVERSATION_ORDER: Record<SpanConversationsScope['sortBy'], string> = {
  lastAt: 'last_at',
  turns: 'turns',
  calls: 'calls',
  tokens: '(input_tokens + output_tokens)',
  errors: 'errors',
};

/**
 * getSpanConversations: `list`, the conversations of the project and range
 * (service and search restrict the spans read) ordered by the sort key, then
 * the id in byte order, paged; `total`, the groups up to
 * SPAN_AGGREGATE_TOTAL_GROUPS_CAP. Each query binds its own parameters.
 */
export function spanConversationsSql(schema: string, params: SpanConversationsScope): { list: NativeQuery; total: NativeQuery } {
  // A list of projects: one conversation per id across them, a turn per (project, trace).
  const multi = Array.isArray(params.projectId);
  const grouped = (b: Binder, withProject: boolean): { source: string; search: string } => {
    const where = [
      multi ? `s.project_id = ANY(${b.bind(params.projectId)})` : `s.project_id = ${b.bind(params.projectId)}`,
      `s.time >= ${b.bind(params.from)}`,
      `s.time <= ${b.bind(params.to)}`,
      ...(params.service ? [`s.service_name = ANY(${b.bind(params.service, '::text[]')})`] : []),
    ];
    const search = params.search ? ` WHERE strpos(lower(cid), lower(${b.bind(params.search, '::text')})) > 0` : '';
    return { source: spanSource(schema, b, where, null, withProject, params), search };
  };
  const direction = params.sortOrder === 'asc' ? 'ASC' : 'DESC';

  const lb = new Binder();
  const l = grouped(lb, multi);
  const firstOrder = 'ORDER BY time, trace_id COLLATE "C", pid COLLATE "C"';
  const perConversation = multi
    ? `COUNT(DISTINCT (pid, trace_id))::bigint AS turns, ${TOTALS}, MIN(time) AS first_at, MAX(time) AS last_at,` +
      ` (array_agg(trace_id ${firstOrder}))[1] AS first_trace, (array_agg(pid ${firstOrder}))[1] AS first_project,` +
      ' array_agg(DISTINCT pid) AS project_ids'
    : `COUNT(DISTINCT trace_id)::bigint AS turns, ${TOTALS}, MIN(time) AS first_at, MAX(time) AS last_at,` +
      ' (array_agg(trace_id ORDER BY time, trace_id COLLATE "C"))[1] AS first_trace';
  const list =
    `SELECT * FROM (SELECT cid, ${perConversation} FROM (${l.source}) s${l.search} GROUP BY cid${having(params)}) g` +
    ` ORDER BY ${CONVERSATION_ORDER[params.sortBy]} ${direction}, cid COLLATE "C" ASC LIMIT ${lb.bind(params.limit)} OFFSET ${lb.bind(params.offset)}`;

  const tb = new Binder();
  const t = grouped(tb, false);
  const total = `SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM (${t.source}) s${t.search} GROUP BY cid${having(params)} LIMIT ${tb.bind(SPAN_AGGREGATE_TOTAL_GROUPS_CAP)}) t`;
  return { list: { query: list, parameters: lb.values }, total: { query: total, parameters: tb.values } };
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
    firstAt: new Date(row.first_at as Date),
    lastAt: new Date(row.last_at as Date),
    firstTraceId: String(row.first_trace),
    firstProjectId: single ?? String(row.first_project),
    projectIds: single !== null ? [single] : sortedProjectIds(row.project_ids),
    sampled: row.sampled === true,
  };
}

/**
 * getSpanConversationTurns: `turns`, the last `limit` traces of the
 * conversation (newest first in the inner read, ascending out), and `total`,
 * the summary of all of them in one pass. Each query binds its own parameters.
 */
export function spanConversationTurnsSql(schema: string, params: SpanConversationTurnsScope): { turns: NativeQuery; total: NativeQuery } {
  // A list of projects: a turn per (project, trace), ties on the trace broken by project id.
  const multi = Array.isArray(params.projectId);
  const source = (b: Binder): string =>
    spanSource(
      schema,
      b,
      [
        multi ? `s.project_id = ANY(${b.bind(params.projectId)})` : `s.project_id = ${b.bind(params.projectId)}`,
        `s.time >= ${b.bind(params.from)}`,
        `s.time <= ${b.bind(params.to)}`,
      ],
      (id) => `${id} = ${b.bind(params.conversationId, '::text')}`,
      multi,
    );
  const tb = new Binder();
  const turns = multi
    ? `SELECT * FROM (SELECT pid, trace_id, MIN(time) AS started_at, ${TOTALS} FROM (${source(tb)}) s GROUP BY pid, trace_id` +
      ` ORDER BY MIN(time) DESC, trace_id COLLATE "C" DESC, pid COLLATE "C" DESC LIMIT ${tb.bind(params.limit)}) t` +
      ' ORDER BY started_at ASC, trace_id COLLATE "C" ASC, pid COLLATE "C" ASC'
    : `SELECT * FROM (SELECT trace_id, MIN(time) AS started_at, ${TOTALS} FROM (${source(tb)}) s GROUP BY trace_id` +
      ` ORDER BY MIN(time) DESC, trace_id COLLATE "C" DESC LIMIT ${tb.bind(params.limit)}) t ORDER BY started_at ASC, trace_id COLLATE "C" ASC`;
  const nb = new Binder();
  const total =
    `SELECT COUNT(DISTINCT ${multi ? '(pid, trace_id)' : 'trace_id'})::bigint AS turns, ${TOTALS},` +
    ` MIN(time) AS first_at, MAX(time) AS last_at FROM (${source(nb)}) s`;
  return { turns: { query: turns, parameters: tb.values }, total: { query: total, parameters: nb.values } };
}

/** One turns row as a turn; `projectId` is the scope read. */
export function toSpanConversationTurn(row: Record<string, unknown>, projectId: string | string[]): SpanConversationTurn {
  return {
    projectId: Array.isArray(projectId) ? String(row.pid) : projectId,
    traceId: String(row.trace_id),
    startedAt: new Date(row.started_at as Date),
    calls: Number(row.calls),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    errors: Number(row.errors),
    sampled: row.sampled === true,
  };
}

/** The summary row of a conversation; null when it has no span. */
export function toSpanConversationSummary(row: Record<string, unknown> | undefined): SpanConversationSummary | null {
  if (!row || Number(row.turns) === 0) return null;
  return {
    turns: Number(row.turns),
    calls: Number(row.calls),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    errors: Number(row.errors),
    firstAt: new Date(row.first_at as Date),
    lastAt: new Date(row.last_at as Date),
    sampled: row.sampled === true,
  };
}

/** getSpanTokenUsage: one pass over the billed spans of the named conversations. */
export function spanTokenUsageSql(schema: string, params: SpanTokenUsageScope): NativeQuery {
  const b = new Binder();
  const key = b.bind(SPAN_CONVERSATION_ATTRIBUTE, '::text');
  const operations = b.bind([...SPAN_TOKEN_USAGE_OPERATIONS], '::text[]');
  const max = b.bind(SPAN_CONVERSATION_MAX_TOKEN_VALUE, '::numeric');
  const ids = b.bind(params.conversationIds, '::text[]');
  const thresholds = b.bind(params.contextThresholds, '::numeric[]');
  const id = column(SPAN_CONVERSATION_ATTRIBUTE);
  const first = (keys: readonly string[]): string => `COALESCE(${[...keys.map((k) => tokenExpr(column(k), max)), 'NULL'].join(', ')})`;
  const conditions = [
    Array.isArray(params.projectId) ? `s.project_id = ANY(${b.bind(params.projectId)})` : `s.project_id = ${b.bind(params.projectId)}`,
    `s.time >= ${b.bind(params.from)}`,
    `s.time <= ${b.bind(params.to)}`,
    ...(params.service ? [`s.service_name = ANY(${b.bind(params.service, '::text[]')})`] : []),
    `s.attributes ? ${key}`,
    `jsonb_typeof(${id}) = 'string'`,
    `${id} #>> '{}' = ANY(${ids})`,
    `${column('gen_ai.operation.name')} #>> '{}' = ANY(${operations})`,
  ];
  const source =
    `SELECT ${id} #>> '{}' AS cid, s.project_id::text AS pid, ${params.groupByTrace ? 's.trace_id' : 'NULL::text'} AS tid,` +
    ` ${nameExpr(SPAN_MODEL_KEYS)} AS model, ${nameExpr(SPAN_PROVIDER_KEYS)} AS provider,` +
    ` to_char(s.time AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,` +
    ` ${first(SPAN_CONVERSATION_TOKEN_KEYS.input)} AS tin, ${first(SPAN_CONVERSATION_TOKEN_KEYS.output)} AS tout,` +
    ` COALESCE(${first(SPAN_CACHE_TOKEN_KEYS.read)}, 0) AS cr, COALESCE(${first(SPAN_CACHE_TOKEN_KEYS.write)}, 0) AS cw,` +
    ` (${SPAN_UNPRICED_TOKEN_KEYS.map((k) => `COALESCE(${tokenExpr(column(k), max)}, 0) > 0`).join(' OR ')}) AS unpriced,` +
    ` ${column('gen_ai.operation.name')} #>> '{}' = 'embeddings' AS embedding` +
    ` FROM ${schema}.spans s, ${record(USAGE_ATTRIBUTES)}` +
    ` WHERE ${conditions.join(' AND ')}`;
  const query =
    'SELECT cid, pid, tid, model, provider, day, band, COUNT(*)::bigint AS calls,' +
    ' SUM(CASE WHEN cr + cw > tin THEN tin ELSE GREATEST(COALESCE(tin, 0) - cr - cw, 0) END)::float8 AS input_tokens, SUM(COALESCE(tout, 0))::float8 AS output_tokens,' +
    ' SUM(cr)::float8 AS cache_read, SUM(cw)::float8 AS cache_write,' +
    ' COUNT(*) FILTER (WHERE unpriced)::bigint AS unpriced,' +
    ' COUNT(*) FILTER (WHERE cr + cw > tin)::bigint AS outside,' +
    ' COUNT(*) FILTER (WHERE tin IS NULL OR (tout IS NULL AND NOT embedding))::bigint AS no_usage' +
    ` FROM (SELECT q.*, (SELECT COUNT(*) FROM unnest(${thresholds}) AS t(v) WHERE COALESCE(q.tin, 0) + CASE WHEN q.cr + q.cw > q.tin THEN q.cr + q.cw ELSE 0 END > t.v)::int AS band FROM (${source}) q) s` +
    ' GROUP BY cid, pid, tid, model, provider, day, band';
  return { query, parameters: b.values };
}

/** getSpanModels: the models of the billed spans, in a conversation or not. */
export function spanModelsSql(schema: string, params: SpanModelsParams): NativeQuery {
  const b = new Binder();
  const operations = b.bind([...SPAN_TOKEN_USAGE_OPERATIONS], '::text[]');
  const keys = b.bind([...SPAN_MODEL_KEYS], '::text[]');
  const conditions = [
    Array.isArray(params.projectId) ? `s.project_id = ANY(${b.bind(params.projectId)})` : `s.project_id = ${b.bind(params.projectId)}`,
    `s.time >= ${b.bind(params.from)}`,
    `s.time <= ${b.bind(params.to)}`,
    `s.attributes ?| ${keys}`,
    `${column('gen_ai.operation.name')} #>> '{}' = ANY(${operations})`,
  ];
  const attributes = ['gen_ai.operation.name', ...SPAN_MODEL_KEYS, ...SPAN_PROVIDER_KEYS];
  const query =
    'SELECT provider, model, COUNT(*)::bigint AS calls FROM (' +
    `SELECT ${nameExpr(SPAN_PROVIDER_KEYS)} AS provider, ${nameExpr(SPAN_MODEL_KEYS)} AS model` +
    ` FROM ${schema}.spans s, ${record(attributes)} WHERE ${conditions.join(' AND ')}) s` +
    ' WHERE model IS NOT NULL GROUP BY provider, model';
  return { query, parameters: b.values };
}

/** One usage row; the engines name the columns alike. */
export function toSpanTokenUsage(row: Record<string, unknown>): SpanTokenUsage {
  return {
    conversationId: String(row.cid),
    projectId: String(row.pid),
    traceId: row.tid == null ? null : String(row.tid),
    model: row.model == null || row.model === '' ? null : String(row.model),
    provider: row.provider == null || row.provider === '' ? null : String(row.provider),
    day: String(row.day),
    contextBand: Number(row.band),
    calls: Number(row.calls),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    cacheReadTokens: Number(row.cache_read),
    cacheWriteTokens: Number(row.cache_write),
    hasUnpricedTokens: Number(row.unpriced) > 0,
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
export function spanConversationOpeningsSql(schema: string, params: SpanConversationOpeningsParams): NativeQuery {
  const b = new Binder();
  const key = b.bind(SPAN_CONVERSATION_ATTRIBUTE, '::text');
  const cid = `(s.attributes ->> ${key})`;
  const conditions = [
    Array.isArray(params.projectId) ? `s.project_id = ANY(${b.bind(params.projectId)})` : `s.project_id = ${b.bind(params.projectId)}`,
    `s.time >= ${b.bind(params.from)}`,
    `s.time <= ${b.bind(params.to)}`,
    `s.trace_id = ANY(${b.bind(params.traceIds, '::text[]')})`,
    `jsonb_typeof(s.attributes -> ${key}) = 'string'`,
    `${cid} = ANY(${b.bind(params.conversationIds, '::text[]')})`,
    `s.attributes ->> 'gen_ai.operation.name' = ANY(${b.bind([...SPAN_CONVERSATION_CALL_OPERATIONS], '::text[]')})`,
  ];
  const query =
    'SELECT cid, pid, trace_id, attributes, events FROM (' +
    `SELECT ${cid} AS cid, s.project_id::text AS pid, s.trace_id, s.time, s.span_id, s.attributes, s.events,` +
    ` row_number() OVER (PARTITION BY s.project_id, ${cid} ORDER BY s.time, s.span_id COLLATE "C") AS n` +
    ` FROM ${schema}.spans s WHERE ${conditions.join(' AND ')}) q` +
    ` WHERE n <= ${b.bind(SPAN_CONVERSATION_OPENING_CALLS)} ORDER BY time, span_id COLLATE "C"`;
  return { query, parameters: b.values };
}

export function toSpanConversationOpening(row: Record<string, unknown>): SpanConversationOpening {
  return {
    conversationId: String(row.cid),
    projectId: String(row.pid),
    traceId: String(row.trace_id),
    attributes: (row.attributes ?? undefined) as SpanConversationOpening['attributes'],
    events: (row.events ?? undefined) as SpanConversationOpening['events'],
  };
}
