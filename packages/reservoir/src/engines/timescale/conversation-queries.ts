// ============================================================================
// TimescaleDB conversation queries (1.9 conversations)
// ============================================================================
// The conversation rules of core/conversation.ts as SQL over `spans`: the id
// is the string `gen_ai.conversation.id` attribute, model calls are decided by
// `gen_ai.operation.name`, a token is a number or a string of digits within
// range (read as numeric, so a bad string never raises). Keys, bounds and
// values are bound parameters; only the schema is interpolated.

import type { NativeQuery } from '../../core/query-translator.js';
import type { SpanConversationsScope, SpanConversationTurnsScope } from '../../core/normalize.js';
import {
  SPAN_AGGREGATE_TOTAL_GROUPS_CAP,
  SPAN_CONVERSATION_ATTRIBUTE,
  SPAN_CONVERSATION_CALL_OPERATIONS,
  SPAN_CONVERSATION_MAX_TOKEN_VALUE,
  SPAN_CONVERSATION_TOKEN_KEYS,
} from '../../core/constants.js';
import type { SpanConversation, SpanConversationTurn } from '../../core/types.js';

/** Binds values in order and hands out their `$n` placeholders. */
class Binder {
  readonly values: unknown[] = [];
  bind(value: unknown, cast = ''): string {
    this.values.push(value);
    return `$${this.values.length}${cast}`;
  }
}

/** A token of the attribute bound as `key`: numeric, NULL when the value is not usable. */
function tokenExpr(key: string, max: string): string {
  const v = `attributes->${key}`;
  const text = `attributes->>${key}`;
  return (
    `CASE jsonb_typeof(${v})` +
    ` WHEN 'number' THEN CASE WHEN (${v})::numeric >= 0 AND (${v})::numeric <= ${max} THEN (${v})::numeric END` +
    ` WHEN 'string' THEN CASE WHEN ${text} ~ '^[0-9]{1,16}$' THEN CASE WHEN (${text})::numeric <= ${max} THEN (${text})::numeric END END` +
    ' END'
  );
}

/** The per-span columns every conversation read needs, over the spans of `where`. */
function spanSource(schema: string, b: Binder, where: string[], idFilter: ((key: string) => string) | null): string {
  const key = b.bind(SPAN_CONVERSATION_ATTRIBUTE, '::text');
  const op = b.bind('gen_ai.operation.name', '::text');
  const calls = b.bind([...SPAN_CONVERSATION_CALL_OPERATIONS], '::text[]');
  const max = b.bind(SPAN_CONVERSATION_MAX_TOKEN_VALUE, '::numeric');
  const side = (keys: readonly string[]): string =>
    `COALESCE(${keys.map((k) => tokenExpr(b.bind(k, '::text'), max)).join(', ')}, 0)`;
  const input = side(SPAN_CONVERSATION_TOKEN_KEYS.input);
  const output = side(SPAN_CONVERSATION_TOKEN_KEYS.output);
  const conditions = [
    ...where,
    `jsonb_typeof(attributes->${key}) = 'string'`,
    `attributes->>${key} <> ''`,
    ...(idFilter ? [idFilter(key)] : []),
  ];
  return (
    `SELECT attributes->>${key} AS cid, trace_id, time, status_code, COALESCE(sample_weight, 1) AS w,` +
    ` COALESCE(attributes->>${op} = ANY(${calls}), false) AS call, ${input} AS tin, ${output} AS tout` +
    ` FROM ${schema}.spans WHERE ${conditions.join(' AND ')}`
  );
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
  const grouped = (b: Binder): { source: string; search: string } => {
    const where = [
      `project_id = ${b.bind(params.projectId)}`,
      `time >= ${b.bind(params.from)}`,
      `time <= ${b.bind(params.to)}`,
      ...(params.service ? [`service_name = ANY(${b.bind(params.service, '::text[]')})`] : []),
    ];
    const search = params.search ? ` WHERE strpos(lower(cid), lower(${b.bind(params.search, '::text')})) > 0` : '';
    return { source: spanSource(schema, b, where, null), search };
  };
  const direction = params.sortOrder === 'asc' ? 'ASC' : 'DESC';

  const lb = new Binder();
  const l = grouped(lb);
  const list =
    `SELECT * FROM (SELECT cid, COUNT(DISTINCT trace_id)::bigint AS turns, ${TOTALS}, MIN(time) AS first_at, MAX(time) AS last_at,` +
    ` (array_agg(trace_id ORDER BY time, trace_id COLLATE "C"))[1] AS first_trace FROM (${l.source}) s${l.search} GROUP BY cid) g` +
    ` ORDER BY ${CONVERSATION_ORDER[params.sortBy]} ${direction}, cid COLLATE "C" ASC LIMIT ${lb.bind(params.limit)} OFFSET ${lb.bind(params.offset)}`;

  const tb = new Binder();
  const t = grouped(tb);
  const total = `SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM (${t.source}) s${t.search} GROUP BY cid LIMIT ${tb.bind(SPAN_AGGREGATE_TOTAL_GROUPS_CAP)}) t`;
  return { list: { query: list, parameters: lb.values }, total: { query: total, parameters: tb.values } };
}

/** One list row as a conversation. */
export function toSpanConversation(row: Record<string, unknown>): SpanConversation {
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
    sampled: row.sampled === true,
  };
}

/**
 * getSpanConversationTurns: `turns`, the last `limit` traces of the
 * conversation (newest first in the inner read, ascending out), and `total`,
 * all of them. Each query binds its own parameters.
 */
export function spanConversationTurnsSql(schema: string, params: SpanConversationTurnsScope): { turns: NativeQuery; total: NativeQuery } {
  const source = (b: Binder): string =>
    spanSource(
      schema,
      b,
      [`project_id = ${b.bind(params.projectId)}`, `time >= ${b.bind(params.from)}`, `time <= ${b.bind(params.to)}`],
      (key) => `attributes->>${key} = ${b.bind(params.conversationId, '::text')}`,
    );
  const tb = new Binder();
  const turns =
    `SELECT * FROM (SELECT trace_id, MIN(time) AS started_at, ${TOTALS} FROM (${source(tb)}) s GROUP BY trace_id` +
    ` ORDER BY MIN(time) DESC, trace_id COLLATE "C" DESC LIMIT ${tb.bind(params.limit)}) t ORDER BY started_at ASC, trace_id COLLATE "C" ASC`;
  const nb = new Binder();
  const total = `SELECT COUNT(DISTINCT trace_id)::int AS n FROM (${source(nb)}) s`;
  return { turns: { query: turns, parameters: tb.values }, total: { query: total, parameters: nb.values } };
}

/** One turns row as a turn. */
export function toSpanConversationTurn(row: Record<string, unknown>): SpanConversationTurn {
  return {
    traceId: String(row.trace_id),
    startedAt: new Date(row.started_at as Date),
    calls: Number(row.calls),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    errors: Number(row.errors),
    sampled: row.sampled === true,
  };
}
