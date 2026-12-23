import { spanConversation, type ConversationMessage, type ConversationSpan } from '@logtide/shared';
import {
  SPAN_CONVERSATIONS_MAX_CANDIDATES,
  SPAN_CONVERSATION_ATTRIBUTE,
  SPAN_AGGREGATE_MAX_LIMIT,
  SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS,
  QueryTimeoutError,
  conversationIdOf,
  isModelCall,
  type SpanConversation,
  type SpanConversationSortBy,
  type SpanConversationTurn,
  type SpanTokenUsage,
} from '@logtide/reservoir';
import { reservoir } from '../../database/reservoir.js';
import { tracesService, toSpanRecord, type SpanRecord } from './service.js';
import { spansOfConversation } from './conversation-turn-spans.js';
import { costOf, sampledCost, type Cost, type PriceLookup } from '../ai-prices/cost.js';
import { priceLookupFor } from '../ai-prices/service.js';

/** Characters of the first user message a list row shows. */
export const PREVIEW_MAX_CHARS = 200;
/** Characters of a question or an answer of a turn. */
export const TURN_TEXT_MAX_CHARS = 4000;
/** Spans read of one trace to describe its turn; the rest of a larger trace is not looked at. */
export const TURN_TRACE_SPAN_CAP = 500;
/** Tools listed on a turn. */
export const TURN_TOOLS_MAX = 50;
/** Turns whose traces are read at the same time. */
const TRACE_READ_CONCURRENCY = 8;
/** Conversations whose first message one preview read looks for (the longest `in` list of a metadata filter). */
const PREVIEW_IDS_PER_READ = 50;
/** Preview reads running at the same time. */
const PREVIEW_READ_CONCURRENCY = 2;
/** Once a search has spent this long reading first messages it starts no other read. */
export const SEARCH_MESSAGES_BUDGET_MS = 10_000;

export interface ConversationListQuery {
  /** One project, or several: one conversation per id across them. */
  projectId: string | string[];
  from: Date;
  to: Date;
  service?: string | string[];
  q?: string;
  hasService?: string;
  model?: string;
  hasErrors?: boolean;
  sortBy?: SpanConversationSortBy;
  sortOrder?: 'asc' | 'desc';
  limit: number;
  offset: number;
}

export interface ConversationListItem {
  id: string;
  turns: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  errors: number;
  firstAt: string;
  lastAt: string;
  sampled: boolean;
  preview: string | null;
  /** The projects holding a span of the conversation, in byte order. */
  projectIds: string[];
  /** The project of the first turn. */
  firstProjectId: string;
  /** Null when the cost could not be read. */
  cost: Cost | null;
}

export interface ConversationListBody {
  conversations: ConversationListItem[];
  total: number;
  /** A search that could not look at every conversation: there may be more matches. */
  totalAtLeast?: boolean;
  /** How many of the most recently active conversations had their first message searched, when not all did. */
  messagesSearched?: number;
  /** How many id matches the sort was over, when more match. */
  idMatchesCapped?: number;
}

export interface ConversationFiltersBody {
  services: string[];
  models: string[];
  /** More services than the list holds. */
  servicesCapped?: boolean;
  /** Set when the models are those seen since then, not over the whole range. */
  modelsFrom?: string;
}

export interface ConversationTurnsQuery {
  /** One project, or several: the turns of the id across them. */
  projectId: string | string[];
  id: string;
  from: Date;
  to: Date;
  limit: number;
  offset: number;
}

export interface ConversationSummaryBody {
  turns: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  errors: number;
  /** Null when the conversation has no span in the range. */
  firstAt: string | null;
  lastAt: string | null;
  sampled: boolean;
  /** Null when the cost could not be read. */
  cost: Cost | null;
}

export interface ConversationTurnBody {
  index: number;
  /** The project of the turn's trace. */
  projectId: string;
  traceId: string;
  startedAt: string;
  durationMs: number;
  service: string;
  operation: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  errors: number;
  models: string[];
  tools: Array<{ name: string; durationMs: number; error: boolean }>;
  question: string | null;
  answer: string | null;
  questionTruncated: boolean;
  answerTruncated: boolean;
  spanId: string | null;
  sampled: boolean;
  /** Null when the cost could not be read. */
  cost: Cost | null;
}

export interface ConversationTurnsBody {
  id: string;
  total: number;
  summary: ConversationSummaryBody;
  traceIds: string[];
  turns: ConversationTurnBody[];
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** `value` cut to `max` characters, never inside a surrogate pair. */
function cut(value: string, max: number): { text: string; truncated: boolean } {
  if (value.length <= max) return { text: value, truncated: false };
  const code = value.charCodeAt(max - 1);
  return { text: value.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max), truncated: true };
}

/** The text parts of a message, one per line; empty when it has none. */
function messageText(message: ConversationMessage): string {
  return message.parts
    .flatMap((p) => (p.type === 'text' ? [p.text] : []))
    .join('\n')
    .trim();
}

const readConversation = (span: ConversationSpan) => {
  try {
    return spanConversation(span);
  } catch {
    return null;
  }
};

/** The last user message with text in the input of a call. */
function questionOf(span: ConversationSpan): string | null {
  const input = readConversation(span)?.input ?? [];
  for (let i = input.length - 1; i >= 0; i--) {
    if (input[i].role !== 'user') continue;
    const t = messageText(input[i]);
    if (t) return t;
  }
  return null;
}

/** The first user message with text of a call, whitespace collapsed. */
function firstUserText(span: ConversationSpan): string | null {
  for (const message of readConversation(span)?.input ?? []) {
    if (message.role !== 'user') continue;
    const t = messageText(message).replace(/\s+/g, ' ').trim();
    if (t) return t;
  }
  return null;
}

/** Runs `fn` over `items`, `limit` at a time, results in order. */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** The order of getSpanConversations, for the conversations a search keeps: the sort key, then the id in byte order. */
function compareConversations(sortBy: SpanConversationSortBy, sortOrder: 'asc' | 'desc') {
  const key = (c: SpanConversation): number =>
    sortBy === 'lastAt' ? c.lastAt.getTime() : sortBy === 'tokens' ? c.inputTokens + c.outputTokens : c[sortBy];
  const direction = sortOrder === 'asc' ? 1 : -1;
  return (a: SpanConversation, b: SpanConversation): number =>
    direction * (key(a) - key(b)) || Buffer.compare(Buffer.from(a.id), Buffer.from(b.id));
}

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim();

const startOrder = (a: SpanRecord, b: SpanRecord): number =>
  new Date(a.start_time).getTime() - new Date(b.start_time).getTime() || (a.span_id < b.span_id ? -1 : a.span_id > b.span_id ? 1 : 0);

const toolName = (s: SpanRecord): string =>
  text(s.attributes?.['gen_ai.tool.name']) ?? (s.operation_name.replace(/^execute_tool\s+/, '') || s.operation_name);

interface PricedUsage {
  rows: SpanTokenUsage[];
  prices: PriceLookup;
}

/**
 * The tokens of the billed calls of the conversations and the prices to cost
 * them, in one storage read; null when they cannot be read, which never fails
 * the page.
 */
async function pricedUsage(query: {
  projectId: string | string[];
  from: Date;
  to: Date;
  service?: string | string[];
  conversationIds: string[];
  groupByTrace: boolean;
}): Promise<PricedUsage | null> {
  try {
    if (query.conversationIds.length === 0) return null;
    const prices = await priceLookupFor(Array.isArray(query.projectId) ? query.projectId : [query.projectId], query);
    // Ids longer than the storage reads are not costed.
    const conversationIds = query.conversationIds.filter((id) => id.length <= 500);
    const rows = await reservoir.getSpanTokenUsage({ ...query, conversationIds, contextThresholds: prices.thresholds });
    return { rows, prices };
  } catch (error) {
    console.warn('[Conversations] The cost could not be read:', (error as Error).message);
    return null;
  }
}

const costFor = (usage: PricedUsage | null, of: (row: SpanTokenUsage) => boolean): Cost | null =>
  usage && costOf(usage.rows.filter(of), usage.prices);

/** A turn as the page shows it, from the spans of its trace (at most TURN_TRACE_SPAN_CAP, in start order). */
function describeTurn(conversationId: string, spans: SpanRecord[], turn: SpanConversationTurn, index: number, cost: Cost | null): ConversationTurnBody {
  const calls = spans.filter((s) => conversationIdOf(s.attributes) === conversationId && isModelCall(s.attributes)).sort(startOrder);
  // In a trace several conversations share, the turn is what is this one's: tools and time alike.
  const { spans: mine } = spansOfConversation(conversationId, spans);
  const start = mine.reduce((min, s) => Math.min(min, new Date(s.start_time).getTime()), Infinity);
  const end = mine.reduce((max, s) => Math.max(max, new Date(s.end_time).getTime()), -Infinity);
  const head = mine.find((s) => !s.parent_span_id) ?? mine[0];

  const models: string[] = [];
  for (const call of calls) {
    const model = text(call.attributes?.['gen_ai.response.model']) ?? text(call.attributes?.['gen_ai.request.model']);
    if (model && !models.includes(model)) models.push(model);
  }
  const tools = mine
    .filter((s) => s.attributes?.['gen_ai.operation.name'] === 'execute_tool')
    .slice(0, TURN_TOOLS_MAX)
    .map((s) => ({ name: toolName(s), durationMs: s.duration_ms, error: s.status_code === 'ERROR' }));

  const questionText = calls.length > 0 ? questionOf(calls[0]) : null;
  const question = questionText === null ? null : cut(questionText, TURN_TEXT_MAX_CHARS);

  // The answer is what the last call that produced an assistant message said; a call that only asks for tools has none.
  let answer: { text: string; truncated: boolean } | null = null;
  let answerSpan: string | null = null;
  for (let i = calls.length - 1; i >= 0; i--) {
    const assistant = (readConversation(calls[i])?.output ?? []).filter((m) => m.role === 'assistant');
    if (assistant.length === 0) continue;
    const said = messageText(assistant[assistant.length - 1]);
    if (said) {
      answer = cut(said, TURN_TEXT_MAX_CHARS);
      answerSpan = calls[i].span_id;
    }
    break;
  }

  return {
    index,
    projectId: turn.projectId,
    traceId: turn.traceId,
    startedAt: turn.startedAt.toISOString(),
    durationMs: Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0,
    service: head?.service_name ?? '',
    operation: head?.operation_name ?? '',
    calls: turn.calls,
    inputTokens: turn.inputTokens,
    outputTokens: turn.outputTokens,
    errors: turn.errors,
    models,
    tools,
    question: question?.text ?? null,
    answer: answer?.text ?? null,
    questionTruncated: question?.truncated ?? false,
    answerTruncated: answer?.truncated ?? false,
    spanId: answerSpan,
    sampled: turn.sampled,
    cost,
  };
}

/**
 * The spans a turn is described from: the first of its trace, and, in a trace
 * longer than that, those carrying the conversation too, which the spans of
 * another conversation could otherwise push out of the read.
 */
async function turnSpans(query: ConversationTurnsQuery, turn: SpanConversationTurn): Promise<SpanRecord[]> {
  const spans = await tracesService.getTraceSpans(turn.traceId, turn.projectId, { limit: TURN_TRACE_SPAN_CAP });
  if (spans.length < TURN_TRACE_SPAN_CAP || query.id.length > 1000) return spans;
  const own = await reservoir.querySpans({
    projectId: turn.projectId,
    traceId: turn.traceId,
    from: query.from,
    to: query.to,
    attributeFilters: [{ key: SPAN_CONVERSATION_ATTRIBUTE, op: 'equals', value: query.id, include_missing: false }],
    limit: TURN_TRACE_SPAN_CAP,
  });
  const read = new Set(spans.map((s) => s.span_id));
  const missing = own.spans.filter((s) => !read.has(s.spanId)).map(toSpanRecord);
  return [...spans, ...missing].sort(startOrder);
}

export class ConversationsService {
  /**
   * The conversations of a page with the first user message of each. The
   * messages come from reads of the spans of the first traces per 50
   * conversations (the reservoir reads spans by trace id in one call); a read
   * that fails, or a conversation whose messages are not there, gives a null
   * preview and never fails the list.
   *
   * With `q` see search().
   */
  async list(query: ConversationListQuery): Promise<ConversationListBody> {
    const q = query.q ? oneLine(query.q) : '';
    let found: { conversations: SpanConversation[]; total: number; totalAtLeast?: boolean; messagesSearched?: number; idMatchesCapped?: number };
    let messages: Map<string, string>;
    if (q) {
      ({ messages, ...found } = await this.search(query, q));
    } else {
      found = await reservoir.getSpanConversations({
        ...this.filtersOf(query),
        sortBy: query.sortBy,
        sortOrder: query.sortOrder,
        limit: query.limit,
        offset: query.offset,
      });
      messages = await this.firstMessages(query, found.conversations)
        .then((r) => r.messages)
        .catch(() => new Map<string, string>());
    }
    const usage = await pricedUsage({
      projectId: query.projectId,
      from: query.from,
      to: query.to,
      service: query.service,
      conversationIds: found.conversations.map((c) => c.id),
      groupByTrace: false,
    });
    return {
      conversations: found.conversations.map((c) => {
        const message = messages.get(c.id);
        return {
          id: c.id,
          turns: c.turns,
          calls: c.calls,
          inputTokens: c.inputTokens,
          outputTokens: c.outputTokens,
          errors: c.errors,
          firstAt: c.firstAt.toISOString(),
          lastAt: c.lastAt.toISOString(),
          sampled: c.sampled,
          preview: message ? cut(message, PREVIEW_MAX_CHARS).text : null,
          projectIds: c.projectIds,
          firstProjectId: c.firstProjectId,
          cost: sampledCost(costFor(usage, (row) => row.conversationId === c.id), c.sampled),
        };
      }),
      total: found.total,
      ...(found.totalAtLeast ? { totalAtLeast: true } : {}),
      ...(found.idMatchesCapped !== undefined ? { idMatchesCapped: found.idMatchesCapped } : {}),
      ...(found.messagesSearched !== undefined ? { messagesSearched: found.messagesSearched } : {}),
    };
  }

  private filtersOf(query: ConversationListQuery) {
    return {
      projectId: query.projectId,
      from: query.from,
      to: query.to,
      service: query.service,
      hasService: query.hasService,
      model: query.model,
      hasErrors: query.hasErrors,
    };
  }

  /**
   * The conversations whose id contains `q`, over the whole range, and those
   * whose first user message does, among the most recently active
   * SPAN_CONVERSATIONS_MAX_CANDIDATES. The messages are read and matched here,
   * with the parser that shows them, so the three engines answer alike. The
   * reads of them have a budget (see firstMessages): `messagesSearched` says
   * how many were looked at when that is not every conversation.
   */
  private async search(query: ConversationListQuery, q: string) {
    const recent = { ...this.filtersOf(query), sortBy: 'lastAt' as const, limit: SPAN_CONVERSATIONS_MAX_CANDIDATES };
    const [byId, candidates] = await Promise.all([
      reservoir.getSpanConversations({ ...recent, search: query.q }),
      reservoir.getSpanConversations(recent),
    ]);
    const { messages, looked } = await this.firstMessages(query, candidates.conversations, Date.now() + SEARCH_MESSAGES_BUDGET_MS);
    const needle = q.toLowerCase();
    const matches = new Map(byId.conversations.map((c) => [c.id, c]));
    for (const c of candidates.conversations) {
      if (messages.get(c.id)?.toLowerCase().includes(needle)) matches.set(c.id, c);
    }
    const sorted = [...matches.values()].sort(compareConversations(query.sortBy ?? 'lastAt', query.sortOrder ?? 'desc'));
    const conversations = sorted.slice(query.offset, query.offset + query.limit);
    // An id match older than the candidates has no message yet.
    const read = new Set(candidates.conversations.map((c) => c.id));
    const older = await this.firstMessages(query, conversations.filter((c) => !read.has(c.id)))
      .then((r) => r.messages)
      .catch(() => new Map<string, string>());
    const capped = candidates.total > looked;
    return {
      conversations,
      total: sorted.length,
      messages: new Map([...messages, ...older]),
      messagesSearched: capped ? looked : undefined,
      // More ids match than one read returns: they are ordered among those only.
      idMatchesCapped: byId.total > byId.conversations.length ? byId.conversations.length : undefined,
      totalAtLeast: capped || byId.total > byId.conversations.length,
    };
  }

  /**
   * The services and models the list can be filtered by. Each is read on its
   * own, so one failing leaves the other; models are only read over the last
   * SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS of a longer range, and `modelsFrom` says so.
   */
  async filters(query: Pick<ConversationListQuery, 'projectId' | 'from' | 'to'>): Promise<ConversationFiltersBody> {
    const modelsFrom = new Date(Math.max(query.from.getTime(), query.to.getTime() - SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS));
    // The services of the spans, not of the traces: a conversation passes through services no trace starts in.
    const [services, models] = await Promise.allSettled([
      reservoir.aggregateSpans({ ...query, groupBy: [{ field: 'service' }], limit: SPAN_AGGREGATE_MAX_LIMIT }),
      reservoir.getSpanModels({ ...query, from: modelsFrom }),
    ]);
    for (const result of [services, models]) {
      if (result.status === 'rejected') console.warn('[Conversations] A filter list could not be read:', (result.reason as Error).message);
    }
    return {
      services: services.status === 'fulfilled' ? services.value.groups.flatMap((g) => (g.values[0] ? [g.values[0]] : [])).sort() : [],
      models: models.status === 'fulfilled' ? [...new Set(models.value.map((m) => m.model))].sort() : [],
      ...(services.status === 'fulfilled' && services.value.totalGroups > services.value.groups.length ? { servicesCapped: true } : {}),
      ...(modelsFrom > query.from ? { modelsFrom: modelsFrom.toISOString() } : {}),
    };
  }

  /**
   * The whole first user message of each conversation that has one, on one
   * line, from the first model calls of its first turn. One read per
   * PREVIEW_IDS_PER_READ conversations, so a search makes at most
   * SPAN_CONVERSATIONS_MAX_CANDIDATES / PREVIEW_IDS_PER_READ of them. After
   * `deadline`, or a read that runs out of time, no more are started:
   * `looked` is how many conversations, from the first, were read.
   */
  private async firstMessages(
    query: Pick<ConversationListQuery, 'projectId' | 'from' | 'to'>,
    conversations: SpanConversation[],
    deadline = Infinity,
  ): Promise<{ messages: Map<string, string>; looked: number }> {
    const messages = new Map<string, string>();
    const read = async (group: SpanConversation[]): Promise<void> => {
      const readable = group.filter((c) => c.id.length <= 1000);
      const calls = await reservoir.getSpanConversationOpenings({
        projectId: query.projectId,
        from: query.from,
        to: query.to,
        conversationIds: readable.map((c) => c.id),
        traceIds: [...new Set(readable.map((c) => c.firstTraceId))],
      });
      // The first turn is a (project, trace): the same trace id in another project is not it.
      const first = new Map(readable.map((c) => [c.id, `${c.firstProjectId}\n${c.firstTraceId}`]));
      for (const call of calls) {
        const id = call.conversationId;
        if (messages.has(id) || first.get(id) !== `${call.projectId}\n${call.traceId}`) continue;
        const message = firstUserText({ attributes: call.attributes, events: call.events });
        if (message) messages.set(id, message);
      }
    };

    let looked = 0;
    const step = PREVIEW_IDS_PER_READ * PREVIEW_READ_CONCURRENCY;
    for (let at = 0; at < conversations.length && Date.now() < deadline; at += step) {
      const groups: SpanConversation[][] = [];
      for (let i = at; i < Math.min(at + step, conversations.length); i += PREVIEW_IDS_PER_READ) {
        groups.push(conversations.slice(i, i + PREVIEW_IDS_PER_READ));
      }
      const results = await Promise.allSettled(groups.map(read));
      for (const [i, result] of results.entries()) {
        if (result.status === 'fulfilled') {
          looked += groups[i].length;
          continue;
        }
        if (!(result.reason instanceof QueryTimeoutError)) throw result.reason;
        return { messages, looked };
      }
    }
    return { messages, looked };
  }

  /** The summary and traceIds of a conversation, and the detail of the turns of one page of it. */
  async turns(query: ConversationTurnsQuery): Promise<ConversationTurnsBody> {
    const read = await reservoir.getSpanConversationTurns({
      projectId: query.projectId,
      conversationId: query.id,
      from: query.from,
      to: query.to,
    });
    const usage = await pricedUsage({
      projectId: query.projectId,
      from: query.from,
      to: query.to,
      conversationIds: read.total > 0 ? [query.id] : [],
      groupByTrace: true,
    });
    const s = read.summary;
    const summary: ConversationSummaryBody = s
      ? {
          turns: s.turns,
          calls: s.calls,
          inputTokens: s.inputTokens,
          outputTokens: s.outputTokens,
          errors: s.errors,
          firstAt: s.firstAt.toISOString(),
          lastAt: s.lastAt.toISOString(),
          sampled: s.sampled,
          cost: sampledCost(costFor(usage, () => true), s.sampled),
        }
      : { turns: 0, calls: 0, inputTokens: 0, outputTokens: 0, errors: 0, firstAt: null, lastAt: null, sampled: false, cost: null };

    // The read holds the last turns when there are more than it returns: their index counts from the real first.
    const firstIndex = read.total - read.turns.length + 1;
    const page = read.turns.slice(query.offset, query.offset + query.limit);
    const turns = await mapPool(page, TRACE_READ_CONCURRENCY, async (turn, i) => {
      // Each turn reads its own project's trace.
      const spans = await turnSpans(query, turn);
      const cost = sampledCost(costFor(usage, (row) => row.projectId === turn.projectId && row.traceId === turn.traceId), turn.sampled);
      return describeTurn(query.id, spans, turn, firstIndex + query.offset + i, cost);
    });
    return { id: query.id, total: read.total, summary, traceIds: read.turns.map((t) => t.traceId), turns };
  }
}

export const conversationsService = new ConversationsService();
