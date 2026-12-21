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
import type { SpanConversationsScope, SpanConversationTurnsScope } from '../../core/normalize.js';
import {
  SPAN_AGGREGATE_TOTAL_GROUPS_CAP,
  SPAN_CONVERSATION_ATTRIBUTE,
  SPAN_CONVERSATION_CALL_OPERATIONS,
  SPAN_CONVERSATION_MAX_TOKEN_VALUE,
  SPAN_CONVERSATION_TOKEN_KEYS,
} from '../../core/constants.js';
import type { SpanConversation, SpanConversationSummary, SpanConversationTurn } from '../../core/types.js';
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
  const stages = spanStages(params, params.search ? { $regex: escapeRegex(params.search), $options: 'i' } : {});
  return {
    list: [
      ...stages,
      { $group: multi ? TURN_GROUP_MULTI : TURN_GROUP },
      { $group: multi ? CONVERSATION_GROUP_MULTI : CONVERSATION_GROUP },
      { $addFields: { k: CONVERSATION_ORDER[params.sortBy] } },
      { $sort: { k: params.sortOrder === 'asc' ? 1 : -1, _id: 1 } },
      { $skip: params.offset },
      { $limit: params.limit },
    ],
    total: [...stages, { $group: { _id: '$cid' } }, { $limit: SPAN_AGGREGATE_TOTAL_GROUPS_CAP }, { $count: 'n' }],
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
