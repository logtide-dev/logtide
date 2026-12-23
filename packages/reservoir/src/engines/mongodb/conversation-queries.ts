// ============================================================================
// MongoDB conversation pipelines (1.9 conversations)
// ============================================================================
// The conversation rules of core/conversation.ts as aggregation pipelines
// over `spans`: the id is the string `gen_ai.conversation.id` attribute (the
// literal key, read with $getField so its dots are plain characters), model
// calls are decided by `gen_ai.operation.name`, a token is a number or a
// string of digits within range. Every read starts on the project and `time`
// index (buildSpanFilter) and groups turns first, so a conversation is the
// sum of its turns.

import type { Document } from 'mongodb';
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
import { buildSpanFilter, sampleWeightExpr } from './apm-queries.js';
import { toNumber } from './bson-number.js';
import { escapeRegex } from './text-query.js';
import { sortedProjectIds } from '../../core/aggregation-helpers.js';

/** The attribute `key` of the span (the key is literal), missing when `attributes` is not an object. */
const attr = (key: string): Document => ({
  $let: {
    vars: { o: '$attributes' },
    in: { $cond: [{ $eq: [{ $type: '$$o' }, 'object'] }, { $getField: { field: { $literal: key }, input: '$$o' } }, '$$REMOVE'] },
  },
});

/** A token of the attribute: the number, or the number in a string of 1 to 16 digits; null when not usable. */
function tokenExpr(key: string): Document {
  const value = (n: Document | string): Document => ({
    $let: {
      vars: { n },
      in: { $cond: [{ $and: [{ $gte: ['$$n', 0] }, { $lte: ['$$n', SPAN_CONVERSATION_MAX_TOKEN_VALUE] }] }, '$$n', null] },
    },
  });
  return {
    $let: {
      vars: { v: attr(key) },
      in: {
        $switch: {
          branches: [
            {
              case: { $eq: [{ $type: '$$v' }, 'string'] },
              then: { $cond: [{ $regexMatch: { input: '$$v', regex: '^[0-9]{1,16}\\z' } }, value({ $toDouble: '$$v' }), null] },
            },
            { case: { $in: [{ $type: '$$v' }, ['int', 'long', 'double', 'decimal']] }, then: value({ $toDouble: '$$v' }) },
          ],
          default: null,
        },
      },
    },
  };
}

const side = (keys: readonly string[]): Document => ({ $ifNull: [...keys.map(tokenExpr), 0] });

/**
 * The spans of the conversations read: project, range and services on the
 * index, then `cid` (a non-empty string), `call` and the tokens `tin` and
 * `tout`. `idMatch` narrows the id further.
 */
function spanStages(params: { projectId: string | string[]; from: Date; to: Date; service?: string[] }, idMatch: Document): Document[] {
  return [
    { $match: buildSpanFilter({ projectId: params.projectId, from: params.from, to: params.to, ...(params.service ? { serviceName: params.service } : {}) }) },
    {
      $addFields: {
        cid: {
          $let: { vars: { v: attr(SPAN_CONVERSATION_ATTRIBUTE) }, in: { $cond: [{ $eq: [{ $type: '$$v' }, 'string'] }, '$$v', null] } },
        },
      },
    },
    { $match: { cid: { $type: 'string', $ne: '', ...idMatch } } },
    {
      $addFields: {
        w: sampleWeightExpr(),
        call: { $in: [attr('gen_ai.operation.name'), [...SPAN_CONVERSATION_CALL_OPERATIONS]] },
        tin: side(SPAN_CONVERSATION_TOKEN_KEYS.input),
        tout: side(SPAN_CONVERSATION_TOKEN_KEYS.output),
      },
    },
  ];
}

type ConversationMatches = Pick<SpanConversationsScope, 'hasService' | 'model' | 'hasErrors'>;

/** What a filter asks a span of the conversation to be: one 0/1 field per filter. */
function matchFields(matches: ConversationMatches): Record<string, Document> {
  const fields: Record<string, Document> = {};
  if (matches.hasService) fields.hs = { $cond: [{ $in: ['$service_name', { $literal: matches.hasService }] }, 1, 0] };
  if (matches.model !== undefined) {
    const billed = { $in: [attr('gen_ai.operation.name'), [...SPAN_TOKEN_USAGE_OPERATIONS]] };
    fields.hm = { $cond: [{ $and: [billed, { $eq: [firstName(SPAN_MODEL_KEYS), { $literal: matches.model }] }] }, 1, 0] };
  }
  return fields;
}

/** `group` carrying the flags of matchFields up one level. */
const withFlags = (group: Document, fields: Record<string, Document>): Document => ({
  ...group,
  ...Object.fromEntries(Object.keys(fields).map((k) => [k, { $max: `$${k}` }])),
});

/** The stage keeping the conversations the filters ask for, after CONVERSATION_GROUP; none without filters. */
function having(matches: ConversationMatches): Document[] {
  const match = {
    ...(matches.hasService ? { hs: 1 } : {}),
    ...(matches.model !== undefined ? { hm: 1 } : {}),
    ...(matches.hasErrors ? { errors: { $gt: 0 } } : {}),
  };
  return Object.keys(match).length > 0 ? [{ $match: match }] : [];
}

/** The sums of one group of spans. */
const SUMS = {
  calls: { $sum: { $cond: ['$call', 1, 0] } },
  tin: { $sum: { $cond: ['$call', '$tin', 0] } },
  tout: { $sum: { $cond: ['$call', '$tout', 0] } },
  errors: { $sum: { $cond: [{ $eq: ['$status_code', 'ERROR'] }, 1, 0] } },
  maxw: { $max: '$w' },
};

/** Per turn (conversation and trace): the sums, the first and the last span time. */
const TURN_GROUP: Document = { _id: { c: '$cid', t: '$trace_id' }, ...SUMS, first: { $min: '$time' }, last: { $max: '$time' } };

/** Per trace of one conversation: the sums, the first and the last span time. */
const TURN_GROUP_OF_TRACE: Document = { _id: '$trace_id', ...SUMS, first: { $min: '$time' }, last: { $max: '$time' } };

/** The sums of turns as the sums of the conversation. */
const CONVERSATION_GROUP: Document = {
  _id: '$_id.c',
  turns: { $sum: 1 },
  calls: { $sum: '$calls' },
  tin: { $sum: '$tin' },
  tout: { $sum: '$tout' },
  errors: { $sum: '$errors' },
  maxw: { $max: '$maxw' },
  // The earliest span, then the smaller trace id: objects compare field by field.
  firstSpan: { $min: { at: '$first', trace: '$_id.t' } },
  last: { $max: '$last' },
};

/** TURN_GROUP over several projects: a turn is a (project, trace). */
const TURN_GROUP_MULTI: Document = { ...TURN_GROUP, _id: { c: '$cid', t: '$trace_id', p: '$project_id' } };

/** CONVERSATION_GROUP over several projects: the first turn also ties on the project, and the projects are kept. */
const CONVERSATION_GROUP_MULTI: Document = {
  ...CONVERSATION_GROUP,
  firstSpan: { $min: { at: '$first', trace: '$_id.t', project: '$_id.p' } },
  projects: { $addToSet: '$_id.p' },
};

/** TURN_GROUP_OF_TRACE over several projects. */
const TURN_GROUP_OF_TRACE_MULTI: Document = { ...TURN_GROUP_OF_TRACE, _id: { t: '$trace_id', p: '$project_id' } };

const CONVERSATION_ORDER: Record<SpanConversationsScope['sortBy'], unknown> = {
  lastAt: '$last',
  turns: '$turns',
  calls: '$calls',
  tokens: { $add: ['$tin', '$tout'] },
  errors: '$errors',
};

/**
 * getSpanConversations: `list`, the conversations sorted by the sort key then
 * the id (strings compare by bytes under the simple collation) and paged;
 * `total`, the groups up to SPAN_AGGREGATE_TOTAL_GROUPS_CAP.
 */
export function spanConversationsPipeline(params: SpanConversationsScope): { list: Document[]; total: Document[] } {
  const multi = Array.isArray(params.projectId);
  const fields = matchFields(params);
  const stages = [
    ...spanStages(params, params.search ? { $regex: escapeRegex(params.search), $options: 'i' } : {}),
    ...(Object.keys(fields).length > 0 ? [{ $addFields: fields }] : []),
  ];
  const conversations: Document[] = [
    { $group: withFlags(multi ? TURN_GROUP_MULTI : TURN_GROUP, fields) },
    { $group: withFlags(multi ? CONVERSATION_GROUP_MULTI : CONVERSATION_GROUP, fields) },
    ...having(params),
  ];
  return {
    list: [
      ...stages,
      ...conversations,
      { $addFields: { k: CONVERSATION_ORDER[params.sortBy] } },
      { $sort: { k: params.sortOrder === 'asc' ? 1 : -1, _id: 1 } },
      { $skip: params.offset },
      { $limit: params.limit },
    ],
    total: [
      ...stages,
      ...(having(params).length > 0 ? conversations : [{ $group: { _id: '$cid' } }]),
      { $limit: SPAN_AGGREGATE_TOTAL_GROUPS_CAP },
      { $count: 'n' },
    ],
  };
}

/** One list document as a conversation; `projectId` is the scope read. */
export function toSpanConversation(doc: Document, projectId: string | string[]): SpanConversation {
  const { at: firstAt, trace: firstTraceId, project } = doc.firstSpan as { at: Date; trace: string; project?: unknown };
  const single = Array.isArray(projectId) ? null : projectId;
  return {
    id: String(doc._id),
    turns: toNumber(doc.turns),
    calls: toNumber(doc.calls),
    inputTokens: toNumber(doc.tin),
    outputTokens: toNumber(doc.tout),
    errors: toNumber(doc.errors),
    firstAt: new Date(firstAt),
    lastAt: new Date(doc.last as Date),
    firstTraceId,
    firstProjectId: single ?? String(project),
    projectIds: single !== null ? [single] : sortedProjectIds(doc.projects),
    sampled: toNumber(doc.maxw) > 1,
  };
}

/**
 * getSpanConversationTurns: `turns`, the last `limit` traces of the
 * conversation (newest first inside, ascending out), and `total`, the summary
 * of all of them (one document, none without a span).
 */
export function spanConversationTurnsPipeline(params: SpanConversationTurnsScope): { turns: Document[]; total: Document[] } {
  // A list of projects: a turn is a (project, trace) under `_id.t` and `_id.p`, ties on the trace broken by project id.
  const multi = Array.isArray(params.projectId);
  const stages = spanStages(params, { $eq: params.conversationId });
  return {
    turns: multi
      ? [
          ...stages,
          { $group: { _id: { t: '$trace_id', p: '$project_id' }, ...SUMS, started: { $min: '$time' } } },
          { $sort: { started: -1, '_id.t': -1, '_id.p': -1 } },
          { $limit: params.limit },
          { $sort: { started: 1, '_id.t': 1, '_id.p': 1 } },
        ]
      : [
          ...stages,
          { $group: { _id: '$trace_id', ...SUMS, started: { $min: '$time' } } },
          { $sort: { started: -1, _id: -1 } },
          { $limit: params.limit },
          { $sort: { started: 1, _id: 1 } },
        ],
    total: [
      ...stages,
      { $group: multi ? TURN_GROUP_OF_TRACE_MULTI : TURN_GROUP_OF_TRACE },
      {
        $group: {
          _id: null,
          turns: { $sum: 1 },
          calls: { $sum: '$calls' },
          tin: { $sum: '$tin' },
          tout: { $sum: '$tout' },
          errors: { $sum: '$errors' },
          maxw: { $max: '$maxw' },
          first: { $min: '$first' },
          last: { $max: '$last' },
        },
      },
    ],
  };
}

/** One turns document as a turn; `projectId` is the scope read. */
export function toSpanConversationTurn(doc: Document, projectId: string | string[]): SpanConversationTurn {
  const id = doc._id as unknown;
  const multi = Array.isArray(projectId);
  return {
    projectId: multi ? String((id as { p: unknown }).p) : (projectId as string),
    traceId: String(multi ? (id as { t: unknown }).t : id),
    startedAt: new Date(doc.started as Date),
    calls: toNumber(doc.calls),
    inputTokens: toNumber(doc.tin),
    outputTokens: toNumber(doc.tout),
    errors: toNumber(doc.errors),
    sampled: toNumber(doc.maxw) > 1,
  };
}

/** The summary document of a conversation; null when it has no span. */
export function toSpanConversationSummary(doc: Document | undefined): SpanConversationSummary | null {
  if (!doc) return null;
  return {
    turns: toNumber(doc.turns),
    calls: toNumber(doc.calls),
    inputTokens: toNumber(doc.tin),
    outputTokens: toNumber(doc.tout),
    errors: toNumber(doc.errors),
    firstAt: new Date(doc.first as Date),
    lastAt: new Date(doc.last as Date),
    sampled: toNumber(doc.maxw) > 1,
  };
}

/** The first usable token value of the keys, null when none is. */
const firstToken = (keys: readonly string[]): Document => ({ $ifNull: [...keys.map(tokenExpr), null] });

/** The first of the keys holding a non-empty string, null when none does. */
const firstName = (keys: readonly string[]): Document =>
  keys.reduceRight<Document | null>(
    (rest, key) => ({
      $let: {
        vars: { v: attr(key) },
        in: { $cond: [{ $and: [{ $eq: [{ $type: '$$v' }, 'string'] }, { $ne: ['$$v', ''] }] }, '$$v', rest] },
      },
    }),
    null,
  )!;

const orZero = (field: string): Document => ({ $ifNull: [field, 0] });

/** getSpanTokenUsage: the billed spans of the named conversations, grouped as they are priced. */
export function spanTokenUsagePipeline(params: SpanTokenUsageScope): Document[] {
  return [
    { $match: buildSpanFilter({ projectId: params.projectId, from: params.from, to: params.to, ...(params.service ? { serviceName: params.service } : {}) }) },
    {
      $addFields: {
        cid: {
          $let: { vars: { v: attr(SPAN_CONVERSATION_ATTRIBUTE) }, in: { $cond: [{ $eq: [{ $type: '$$v' }, 'string'] }, '$$v', null] } },
        },
        op: attr('gen_ai.operation.name'),
      },
    },
    { $match: { cid: { $in: params.conversationIds }, op: { $in: [...SPAN_TOKEN_USAGE_OPERATIONS] } } },
    {
      $addFields: {
        tin: firstToken(SPAN_CONVERSATION_TOKEN_KEYS.input),
        tout: firstToken(SPAN_CONVERSATION_TOKEN_KEYS.output),
        cr: { $ifNull: [firstToken(SPAN_CACHE_TOKEN_KEYS.read), 0] },
        cw: { $ifNull: [firstToken(SPAN_CACHE_TOKEN_KEYS.write), 0] },
        unpriced: { $or: SPAN_UNPRICED_TOKEN_KEYS.map((key) => ({ $gt: [{ $ifNull: [tokenExpr(key), 0] }, 0] })) },
        model: firstName(SPAN_MODEL_KEYS),
        provider: firstName(SPAN_PROVIDER_KEYS),
        day: { $dateToString: { date: '$time', format: '%Y-%m-%d', timezone: 'UTC' } },
      },
    },
    { $addFields: { outside: { $and: [{ $ne: ['$tin', null] }, { $gt: [{ $add: ['$cr', '$cw'] }, '$tin'] }] } } },
    {
      $group: {
        _id: {
          cid: '$cid',
          pid: '$project_id',
          tid: params.groupByTrace ? '$trace_id' : null,
          model: '$model',
          provider: '$provider',
          day: '$day',
          band: { $size: { $filter: { input: { $literal: params.contextThresholds }, cond: { $gt: [{ $add: [orZero('$tin'), { $cond: ['$outside', { $add: ['$cr', '$cw'] }, 0] }] }, '$$this'] } } } },
        },
        calls: { $sum: 1 },
        input_tokens: {
          $sum: { $cond: ['$outside', '$tin', { $max: [{ $subtract: [orZero('$tin'), { $add: ['$cr', '$cw'] }] }, 0] }] },
        },
        output_tokens: { $sum: orZero('$tout') },
        cache_read: { $sum: '$cr' },
        cache_write: { $sum: '$cw' },
        unpriced: { $sum: { $cond: ['$unpriced', 1, 0] } },
        outside: { $sum: { $cond: ['$outside', 1, 0] } },
        no_usage: {
          $sum: {
            $cond: [{ $or: [{ $eq: ['$tin', null] }, { $and: [{ $eq: ['$tout', null] }, { $ne: ['$op', 'embeddings'] }] }] }, 1, 0],
          },
        },
      },
    },
  ];
}

/** getSpanModels: the models of the billed spans, in a conversation or not. */
export function spanModelsPipeline(params: SpanModelsParams): Document[] {
  return [
    { $match: buildSpanFilter({ projectId: params.projectId, from: params.from, to: params.to }) },
    { $match: { $expr: { $in: [attr('gen_ai.operation.name'), { $literal: [...SPAN_TOKEN_USAGE_OPERATIONS] }] } } },
    { $group: { _id: { model: firstName(SPAN_MODEL_KEYS), provider: firstName(SPAN_PROVIDER_KEYS) }, calls: { $sum: 1 } } },
    { $match: { '_id.model': { $ne: null } } },
  ];
}

/** One usage document as a row. */
export function toSpanTokenUsage(doc: Document): SpanTokenUsage {
  const id = doc._id as Record<string, unknown>;
  return {
    conversationId: String(id.cid),
    projectId: String(id.pid),
    traceId: id.tid == null ? null : String(id.tid),
    model: id.model == null ? null : String(id.model),
    provider: id.provider == null ? null : String(id.provider),
    day: String(id.day),
    contextBand: toNumber(id.band),
    calls: toNumber(doc.calls),
    inputTokens: toNumber(doc.input_tokens),
    outputTokens: toNumber(doc.output_tokens),
    cacheReadTokens: toNumber(doc.cache_read),
    cacheWriteTokens: toNumber(doc.cache_write),
    hasUnpricedTokens: toNumber(doc.unpriced) > 0,
    callsWithoutUsage: toNumber(doc.no_usage),
    cacheOutsideInput: toNumber(doc.outside) > 0,
  };
}

export function toSpanModel(doc: Document): SpanModel {
  const id = doc._id as { model: unknown; provider: unknown };
  return { provider: id.provider == null ? null : String(id.provider), model: String(id.model), calls: toNumber(doc.calls) };
}

/**
 * getSpanConversationOpenings: the first SPAN_CONVERSATION_OPENING_CALLS model
 * calls of each (project, conversation) in the named traces.
 */
export function spanConversationOpeningsPipeline(params: SpanConversationOpeningsParams): Document[] {
  return [
    { $match: buildSpanFilter({ projectId: params.projectId, traceId: params.traceIds, from: params.from, to: params.to }) },
    {
      $addFields: {
        cid: {
          $let: { vars: { v: attr(SPAN_CONVERSATION_ATTRIBUTE) }, in: { $cond: [{ $eq: [{ $type: '$$v' }, 'string'] }, '$$v', null] } },
        },
        op: attr('gen_ai.operation.name'),
      },
    },
    { $match: { cid: { $in: params.conversationIds }, op: { $in: [...SPAN_CONVERSATION_CALL_OPERATIONS] } } },
    { $sort: { time: 1, span_id: 1 } },
    {
      $group: {
        _id: { p: '$project_id', c: '$cid' },
        calls: {
          $firstN: {
            n: SPAN_CONVERSATION_OPENING_CALLS,
            input: { at: '$time', span: '$span_id', trace: '$trace_id', attributes: '$attributes', events: '$events' },
          },
        },
      },
    },
    { $unwind: '$calls' },
    { $sort: { 'calls.at': 1, 'calls.span': 1 } },
  ];
}

export function toSpanConversationOpening(doc: Document): SpanConversationOpening {
  const id = doc._id as { p: unknown; c: unknown };
  const call = doc.calls as { trace: string; attributes?: unknown; events?: unknown };
  return {
    conversationId: String(id.c),
    projectId: String(id.p),
    traceId: call.trace,
    attributes: (call.attributes ?? undefined) as SpanConversationOpening['attributes'],
    events: (call.events ?? undefined) as SpanConversationOpening['events'],
  };
}
