// getSpanConversations and getSpanConversationTurns conformance (1.9
// conversations): spans of the projects read sharing a non-empty string
// `gen_ai.conversation.id` attribute, their turns (traces), model calls,
// tokens, errors, sort orders with byte-order ties, paging, the capped total,
// the inclusive `time` range and project isolation. Every case reads its own
// projects.

import { describe, expect, it } from 'vitest';
import type {
  SpanConversation,
  SpanConversationsParams,
  SpanConversationTurnsParams,
  SpanRecord,
  SpanTokenUsage,
  SpanTokenUsageParams,
} from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';

const T = (hh: number, mm = 0, ss = 0, ms = 0): number => Date.UTC(2026, 0, 9, hh, mm, ss, ms);
const project = (n: number): string => `00000000-0000-4000-8000-0000000f${String(900 + n).padStart(4, '0')}`;

const RANGE = { from: new Date(T(9, 0)), to: new Date(T(13, 0)) };
const KEY = 'gen_ai.conversation.id';

function span(projectId: string, spanId: string, traceId: string, at: number, extra: Partial<SpanRecord> = {}): SpanRecord {
  const durationMs = extra.durationMs ?? 10;
  return {
    time: new Date(at),
    spanId,
    traceId,
    projectId,
    serviceName: 'api',
    operationName: 'op',
    startTime: new Date(at),
    endTime: new Date(at + durationMs),
    durationMs,
    ...extra,
  };
}

/** A span of conversation `id`, its other attributes after. */
const inConv = (projectId: string, spanId: string, traceId: string, at: number, id: unknown, attributes: Record<string, unknown>, extra: Partial<SpanRecord> = {}): SpanRecord =>
  span(projectId, spanId, traceId, at, { attributes: { [KEY]: id, ...attributes }, ...extra });

/** A model call of conversation `id`. */
const chat = (projectId: string, spanId: string, traceId: string, at: number, id: string, input?: unknown, output?: unknown, extra: Partial<SpanRecord> = {}): SpanRecord =>
  inConv(projectId, spanId, traceId, at, id, {
    'gen_ai.operation.name': 'chat',
    ...(input !== undefined ? { 'gen_ai.usage.input_tokens': input } : {}),
    ...(output !== undefined ? { 'gen_ai.usage.output_tokens': output } : {}),
  }, extra);

const C1 = project(1);
const SPECIAL = { quote: 'q"uote', percent: '100%_done\\path', unicode: 'ünï-😀', apostrophe: "it's", upper: 'UPPER-case', decoy: '100xydone' };

const C1_SPANS: SpanRecord[] = [
  // alpha: two turns; the agent span repeats the sum of its calls and counts no tokens.
  inConv(C1, 'a1-agent', 'cv-a1', T(10, 0), 'alpha', { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.output_tokens': 50 }),
  chat(C1, 'a1-c1', 'cv-a1', T(10, 0, 1), 'alpha', 10, 5),
  chat(C1, 'a1-c2', 'cv-a1', T(10, 0, 2), 'alpha', 20, 7),
  inConv(C1, 'a1-tool', 'cv-a1', T(10, 0, 3), 'alpha', { 'gen_ai.operation.name': 'execute_tool' }, { serviceName: 'worker', statusCode: 'ERROR' }),
  // A span of the trace without the id is not part of the conversation, error or not.
  span(C1, 'a1-noid', 'cv-a1', T(10, 0, 4), { statusCode: 'ERROR', attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': 999 } }),
  chat(C1, 'a2-c1', 'cv-a2', T(10, 30), 'alpha', '30', '8'),

  // beta: one turn of model calls in every spelling and every unusable value.
  inConv(C1, 'b1', 'cv-b1', T(10, 15, 1), 'beta', { 'gen_ai.operation.name': 'text_completion', 'gen_ai.usage.prompt_tokens': 5, 'gen_ai.usage.completion_tokens': 3 }),
  inConv(C1, 'b2', 'cv-b1', T(10, 15, 2), 'beta', { 'gen_ai.operation.name': 'generate_content', 'gen_ai.usage.input_tokens': 7, 'gen_ai.usage.output_tokens': 2, 'gen_ai.usage.prompt_tokens': 999, 'gen_ai.usage.completion_tokens': 999 }),
  chat(C1, 'b3', 'cv-b1', T(10, 15, 3), 'beta'),
  inConv(C1, 'b4', 'cv-b1', T(10, 15, 4), 'beta', { 'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': -1, 'gen_ai.usage.prompt_tokens': 4, 'gen_ai.usage.output_tokens': 'abc', 'gen_ai.usage.completion_tokens': 6 }),
  chat(C1, 'b5', 'cv-b1', T(10, 15, 5), 'beta', true, [1]),
  chat(C1, 'b6', 'cv-b1', T(10, 15, 6), 'beta', '1.5', 2.5),
  chat(C1, 'b7', 'cv-b1', T(10, 15, 7), 'beta', 1e16, '12345678901234567'),
  inConv(C1, 'b8', 'cv-b1', T(10, 15, 8), 'beta', { 'gen_ai.operation.name': 'embeddings', 'gen_ai.usage.input_tokens': 1000 }),
  inConv(C1, 'b9', 'cv-b1', T(10, 15, 9), 'beta', { 'gen_ai.operation.name': 'Chat', 'gen_ai.usage.input_tokens': 50 }),

  // gamma: three turns, two of them at the same instant (the smaller trace id is first), one sampled.
  chat(C1, 'g-x', 'cv-g2', T(11, 0), 'gamma', 1, 1, { statusCode: 'ERROR' }),
  chat(C1, 'g-y', 'cv-g1', T(11, 0), 'gamma', 2, 2, { statusCode: 'ERROR' }),
  chat(C1, 'g-z', 'cv-g3', T(11, 5), 'gamma', 3, 3, { sampleWeight: 5, statusCode: 'ERROR' }),

  // delta and epsilon share a trace with a span of no conversation.
  chat(C1, 'd1', 'cv-de', T(11, 10), 'delta', 3, 3),
  chat(C1, 'e1', 'cv-de', T(11, 10, 1), 'epsilon', 4, 4),
  span(C1, 'de-none', 'cv-de', T(11, 10, 2)),

  // Not conversations: ids that are not non-empty strings, and a nested path.
  ...[123, true, '', null, ['x'], { a: 1 }].map((id, i) => chat(C1, `bad${i}`, `cv-bad${i}`, T(11, 15, i), 'ignored', 1, 1, { attributes: { [KEY]: id, 'gen_ai.operation.name': 'chat' } })),
  span(C1, 'nested', 'cv-nested', T(11, 16), { attributes: { gen_ai: { conversation: { id: 'nested' } }, 'gen_ai.operation.name': 'chat' } }),

  // Ids made of characters a query can break on.
  chat(C1, 's1', 'cv-s1', T(11, 20), SPECIAL.quote, 1, 1),
  chat(C1, 's2', 'cv-s2', T(11, 21), SPECIAL.percent, 1, 1),
  chat(C1, 's3', 'cv-s3', T(11, 22), SPECIAL.unicode, 1, 1),
  chat(C1, 's4', 'cv-s4', T(11, 23), SPECIAL.apostrophe, 1, 1),
  chat(C1, 's5', 'cv-s5', T(11, 24), SPECIAL.upper, 1, 1),
  chat(C1, 's6', 'cv-s6', T(11, 25), SPECIAL.decoy, 1, 1),

  chat(C1, 'o1', 'cv-o', T(11, 30), 'omega', 9, 9, { serviceName: 'worker' }),
];

/** The same ids in other projects: nothing leaks across. */
const C6 = project(6);
const C7 = project(7);
const SHARED_SPANS: SpanRecord[] = [
  chat(C6, 'sh1', 'cv-sh1', T(10, 0), 'shared', 10, 10),
  chat(C6, 'sh2', 'cv-sh2', T(10, 5), 'shared', 5, 5),
  chat(C7, 'sh3', 'cv-sh3', T(10, 7), 'shared', 1, 1),
  chat(C7, 'sh4', 'cv-sh4', T(10, 8), 'other', 1, 1),
];

/** The same trace id in two projects at the same instant: two turns, the smaller project first. */
const C10 = project(10);
const C11 = project(11);
const TWIN_SPANS: SpanRecord[] = [
  chat(C11, 'tw-b', 'tw-1', T(10, 0), 'twin', 2, 2),
  chat(C10, 'tw-a', 'tw-1', T(10, 0), 'twin', 1, 1, { statusCode: 'ERROR' }),
  chat(C11, 'tw-c', 'tw-2', T(10, 1), 'twin', 4, 4),
];

/** Ties: every sort has equal values, broken by id in byte order (`Z-up` sorts before `c-a`). */
const C2 = project(2);
const turn = (id: string, trace: string, at: number, input: number, output: number, error = false): SpanRecord =>
  chat(C2, `${trace}-s`, trace, at, id, input, output, error ? { statusCode: 'ERROR' } : {});
const C2_SPANS: SpanRecord[] = [
  turn('c-a', 'sa1', T(10, 0), 10, 5, true),
  turn('c-a', 'sa2', T(10, 5), 10, 5),
  turn('c-b', 'sb1', T(10, 0), 10, 5),
  turn('c-b', 'sb2', T(10, 5), 10, 5),
  turn('c-c', 'sc1', T(10, 5), 3, 2, true),
  turn('c-d', 'sd1', T(10, 0), 2, 1),
  turn('c-d', 'sd2', T(10, 0, 30), 1, 1),
  turn('c-d', 'sd3', T(10, 1), 1, 0),
  turn('c-e', 'se1', T(10, 5), 20, 20, true),
  turn('Z-up', 'sz1', T(10, 5), 3, 2, true),
];

/** Range edges: the window is [10:00:00.000, 10:10:00.000], both inclusive. */
const C4 = project(4);
const EDGE = { from: new Date(T(10, 0)), to: new Date(T(10, 10)) };
const C4_SPANS: SpanRecord[] = [
  chat(C4, 'e-before', 'ce-before', T(9, 59, 59, 999), 'edge-before', 1, 1),
  chat(C4, 'e-from', 'ce-from', T(10, 0), 'edge-from', 1, 1),
  chat(C4, 'e-to', 'ce-to', T(10, 10), 'edge-to', 1, 1),
  chat(C4, 'e-after', 'ce-after', T(10, 10, 0, 1), 'edge-after', 1, 1),
  chat(C4, 'e-s1', 'ce-s1', T(9, 59, 59, 999), 'edge-span', 5, 5),
  chat(C4, 'e-s2', 'ce-s2', T(10, 0), 'edge-span', 1, 1),
];

/** Paging: seven conversations of one span each, a minute apart. */
const C5 = project(5);
const C5_SPANS: SpanRecord[] = Array.from({ length: 7 }, (_, i) => chat(C5, `p${i}`, `cp${i}`, T(10, i), `page-${i}`, 1, 1));

/** Turns: more than the limit, and more than the most a read may return. */
const C8 = project(8);
const HUGE = 1005;
const C8_SPANS: SpanRecord[] = [
  ...Array.from({ length: 5 }, (_, i) => chat(C8, `l${i}`, `lt-${i}`, T(10, 0, i), 'long', 1, 1)),
  ...Array.from({ length: HUGE }, (_, i) => chat(C8, `h${i}`, `ht-${String(i).padStart(4, '0')}`, T(11, 0) + i * 1000, 'huge', 1, 1)),
];

/** More conversations than the total is allowed to count. */
const C9 = project(9);
const CAP_BASE = Date.UTC(2026, 0, 9, 9, 0, 0);
const C9_SPANS: SpanRecord[] = Array.from({ length: 10_050 }, (_, i) => chat(C9, `k${i}`, `ck${i}`, CAP_BASE + i * 1000, `cap-${String(i).padStart(5, '0')}`, 1, 1));

/** A span with `gen_ai.*` attributes of conversation `id`, the operation and short names for the usual keys. */
const use = (
  projectId: string,
  spanId: string,
  traceId: string,
  at: number,
  id: unknown,
  operation: string | null,
  attributes: Record<string, unknown>,
  extra: Partial<SpanRecord> = {},
): SpanRecord => inConv(projectId, spanId, traceId, at, id, { ...(operation === null ? {} : { 'gen_ai.operation.name': operation }), ...attributes }, extra);

const MODEL = (request: unknown, provider?: unknown): Record<string, unknown> => ({
  'gen_ai.request.model': request,
  ...(provider === undefined ? {} : { 'gen_ai.provider.name': provider }),
});
const IO = (input?: unknown, output?: unknown): Record<string, unknown> => ({
  ...(input === undefined ? {} : { 'gen_ai.usage.input_tokens': input }),
  ...(output === undefined ? {} : { 'gen_ai.usage.output_tokens': output }),
});

/** Token usage: models and providers, which spans are calls, cached and unpriced tokens. */
const U1 = project(20);
const U1_SPANS: SpanRecord[] = [
  // m: two models, two spellings of the model and of the provider.
  use(U1, 'm1', 'u-m1', T(10, 0), 'm', 'chat', { ...MODEL('gpt-4o', 'openai'), 'gen_ai.response.model': 'gpt-4o-2024-08-06', ...IO(100, 10) }),
  use(U1, 'm2', 'u-m1', T(10, 1), 'm', 'chat', { ...MODEL('gpt-4o', 'openai'), 'gen_ai.response.model': 'gpt-4o-2024-08-06', ...IO(1, 2) }),
  use(U1, 'm3', 'u-m1', T(10, 2), 'm', 'text_completion', { 'gen_ai.request.model': 'claude-x', 'gen_ai.system': 'anthropic', ...IO('7', '3') }),
  use(U1, 'm4', 'u-m2', T(10, 3), 'm', 'generate_content', { 'gen_ai.response.model': '', 'gen_ai.request.model': 'gem', 'gen_ai.provider.name': '', 'gen_ai.system': 'gcp.gemini', ...IO(5, 5) }),
  use(U1, 'm5', 'u-m2', T(10, 4), 'm', 'embeddings', { ...MODEL('embed', 'openai'), ...IO(1000) }),
  // Model and provider that are not non-empty strings are unknown.
  use(U1, 'm6', 'u-m2', T(10, 5), 'm', 'chat', { ...MODEL(42, ['openai']), ...IO(9, 9) }),
  // Not calls: the agent repeats the sum of its calls, a tool and a span of no operation carry nothing to price.
  use(U1, 'm7', 'u-m2', T(10, 6), 'm', 'invoke_agent', { ...MODEL('gpt-4o', 'openai'), ...IO(122, 29) }),
  use(U1, 'm8', 'u-m2', T(10, 7), 'm', 'execute_tool', IO(50, 50)),
  use(U1, 'm9', 'u-m2', T(10, 8), 'm', null, { ...MODEL('gpt-4o', 'openai'), ...IO(50, 50) }),

  // cache: input holds the cached tokens, which leave it call by call, never below zero.
  use(U1, 'c1', 'u-c1', T(10, 0), 'cache', 'chat', { ...MODEL('k', 'p'), ...IO(100, 1), 'gen_ai.usage.cache_read.input_tokens': 60, 'gen_ai.usage.cache_write.input_tokens': 10 }),
  use(U1, 'c2', 'u-c1', T(10, 1), 'cache', 'chat', { ...MODEL('k', 'p'), ...IO(5, 1), 'gen_ai.usage.cache_read.input_tokens': '80', 'gen_ai.usage.cache_creation.input_tokens': 4 }),
  use(U1, 'c3', 'u-c1', T(10, 2), 'cache', 'chat', { ...MODEL('k', 'p'), ...IO(50, 1), 'gen_ai.usage.cache_write.input_tokens': 3, 'gen_ai.usage.cache_creation.input_tokens': 999 }),
  use(U1, 'c4', 'u-c1', T(10, 3), 'cache', 'chat', { ...MODEL('k', 'p'), ...IO(30, 1), 'gen_ai.usage.cache_read.input_tokens': -2, 'gen_ai.usage.cache_write.input_tokens': 'x', 'gen_ai.usage.cache_creation.input_tokens': 2 }),

  // flags: tokens with no price of their own, and calls with no token counts.
  use(U1, 'f1', 'u-f', T(10, 0), 'flag-reasoning', 'chat', { ...MODEL('r'), ...IO(1, 1), 'gen_ai.usage.reasoning.output_tokens': 1 }),
  use(U1, 'f2', 'u-f', T(10, 1), 'flag-audio-in', 'chat', { ...MODEL('r'), ...IO(1, 1), 'gen_ai.usage.audio.input_tokens': '3' }),
  use(U1, 'f3', 'u-f', T(10, 2), 'flag-audio-out', 'chat', { ...MODEL('r'), ...IO(1, 1), 'gen_ai.usage.audio.output_tokens': 2 }),
  use(U1, 'f4', 'u-f', T(10, 3), 'flag-zero', 'chat', { ...MODEL('r'), ...IO(1, 1), 'gen_ai.usage.reasoning.output_tokens': 0, 'gen_ai.usage.audio.input_tokens': 'no' }),
  use(U1, 'n1', 'u-n', T(10, 0), 'nousage', 'chat', MODEL('r')),
  use(U1, 'n2', 'u-n', T(10, 1), 'nousage', 'chat', { ...MODEL('r'), ...IO(5) }),
  use(U1, 'n3', 'u-n', T(10, 2), 'nousage', 'chat', { ...MODEL('r'), ...IO(undefined, 5) }),
  use(U1, 'n4', 'u-n', T(10, 3), 'nousage', 'chat', { ...MODEL('r'), ...IO(1.5e16, 'abc') }),
  use(U1, 'n5', 'u-n', T(10, 4), 'nousage', 'embeddings', { ...MODEL('r'), ...IO(5) }),
  use(U1, 'n6', 'u-n', T(10, 5), 'nousage', 'embeddings', MODEL('r')),
  use(U1, 'n7', 'u-n', T(10, 6), 'nousage', 'chat', { ...MODEL('r'), 'gen_ai.usage.prompt_tokens': 2, 'gen_ai.usage.completion_tokens': 3 }),
];

/** Context thresholds: calls below, on and above them. */
const U2 = project(21);
const U2_SPANS: SpanRecord[] = [0, 99, 100, 101, 200, 201, 5000].map((input, i) =>
  use(U2, `b${i}`, 'u-b', T(10, i), 'bands', 'chat', { ...MODEL('t', 'p'), ...IO(input, 1), 'gen_ai.usage.cache_read.input_tokens': Math.min(input, 90) }),
);

/** Cached tokens reported outside the input. */
const U9 = project(28);
const U9_SPANS: SpanRecord[] = [
  use(U9, 'x1', 'u-x', T(10, 0), 'out', 'chat', { ...MODEL('k', 'p'), ...IO(10, 1), 'gen_ai.usage.cache_read.input_tokens': 150 }),
  use(U9, 'x2', 'u-x', T(10, 1), 'out', 'chat', { ...MODEL('k', 'p'), ...IO(90, 1), 'gen_ai.usage.cache_read.input_tokens': 90, 'gen_ai.usage.cache_write.input_tokens': 40 }),
  use(U9, 'x3', 'u-x', T(10, 2), 'out', 'chat', { ...MODEL('k', 'p'), ...IO(100, 1), 'gen_ai.usage.cache_read.input_tokens': 100 }),
];

/** Days, traces, projects, services and edges. */
const U3 = project(22);
const U4 = project(23);
const U5 = project(24);
const DAY = (d: number, hh: number, mm = 0, ss = 0, ms = 0): number => Date.UTC(2026, 0, d, hh, mm, ss, ms);
const U_DAYS = { from: new Date(DAY(9, 0)), to: new Date(DAY(12, 0)) };
const ONE = { ...MODEL('d', 'p'), ...IO(1, 1) };
const U3_SPANS: SpanRecord[] = [
  use(U3, 'd1', 'u-d1', DAY(9, 23, 59, 59, 999), 'days', 'chat', ONE),
  use(U3, 'd2', 'u-d1', DAY(10, 0), 'days', 'chat', ONE, { serviceName: 'worker' }),
  use(U3, 'd3', 'u-d2', DAY(10, 12), 'days', 'chat', ONE),
  use(U3, 'o1', 'u-d2', DAY(10, 12), 'other', 'chat', ONE),
  use(U3, 'x1', 'u-d2', DAY(10, 13), '', 'chat', ONE),
  use(U3, 'x2', 'u-d2', DAY(10, 13), 7, 'chat', ONE),
  use(U4, 'p1', 'u-d1', DAY(10, 1), 'days', 'chat', ONE),
  use(U5, 'z1', 'u-d1', DAY(10, 1), 'days', 'chat', { ...MODEL('secret', 'p'), ...IO(1000, 1000) }),
];

/** Models seen: with and without a conversation. */
const U6 = project(25);
const U7 = project(26);
const U6_SPANS: SpanRecord[] = [
  use(U6, 's1', 'u-s', T(10, 0), 'c', 'chat', { ...MODEL('a', 'openai'), ...IO(1, 1) }),
  span(U6, 's2', 'u-s', T(10, 1), { attributes: { 'gen_ai.operation.name': 'embeddings', ...MODEL('a', 'openai') } }),
  span(U6, 's3', 'u-s', T(10, 2), { attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'req', 'gen_ai.response.model': 'res', 'gen_ai.system': 'sys' } }),
  span(U6, 's4', 'u-s', T(10, 3), { attributes: { 'gen_ai.operation.name': 'chat' } }),
  span(U6, 's5', 'u-s', T(10, 4), { attributes: { 'gen_ai.operation.name': 'invoke_agent', ...MODEL('agent-only', 'p') } }),
  span(U6, 's6', 'u-s', T(10, 5), { attributes: { http: 'x' } }),
  span(U7, 's7', 'u-s', T(10, 6), { attributes: { 'gen_ai.operation.name': 'chat', ...MODEL('hidden', 'p') } }),
];

/** A page of conversations, each with many calls to several models. */
const U8 = project(27);
const U8_SPANS: SpanRecord[] = Array.from({ length: 3000 }, (_, i) =>
  use(U8, `pg${i}`, `u-pg${i % 100}`, T(10, 0) + i * 100, `page-${i % 100}`, 'chat', { ...MODEL(`model-${i % 3}`, 'p'), ...IO(2, 1) }),
);

const iso = (ms: number): string => new Date(ms).toISOString();
const ids = (conversations: SpanConversation[]): string[] => conversations.map((c) => c.id);

export function describeSpanConversationsConformance(ctx: ConformanceContext): void {
  describe('span conversations', () => {
    const seeded = new Map<string, Promise<void>>();
    const seed = (name: string, spans: SpanRecord[]): Promise<void> => {
      let p = seeded.get(name);
      if (!p) {
        p = (async () => {
          const result = await ctx.subject().ingestSpans(spans.map((s) => structuredClone(s)));
          expect(result.failed).toBe(0);
        })();
        seeded.set(name, p);
      }
      return p;
    };
    const list = async (name: string, spans: SpanRecord[], projectId: string | string[], params: Partial<SpanConversationsParams> = {}) => {
      await seed(name, spans);
      return ctx.subject().getSpanConversations({ projectId, ...RANGE, ...params });
    };
    const turnsOf = async (name: string, spans: SpanRecord[], projectId: string | string[], conversationId: string, params: Partial<SpanConversationTurnsParams> = {}) => {
      await seed(name, spans);
      return ctx.subject().getSpanConversationTurns({ projectId, conversationId, ...RANGE, ...params });
    };
    const main = (params: Partial<SpanConversationsParams> = {}) => list('c1', C1_SPANS, C1, params);
    const mainTurns = (id: string, params: Partial<SpanConversationTurnsParams> = {}) => turnsOf('c1', C1_SPANS, C1, id, params);

    it('SC01 every conversation with its numbers, last activity first', async () => {
      const r = await main();
      expect(ids(r.conversations)).toEqual([
        'omega', SPECIAL.decoy, SPECIAL.upper, SPECIAL.apostrophe, SPECIAL.unicode, SPECIAL.percent, SPECIAL.quote,
        'epsilon', 'delta', 'gamma', 'alpha', 'beta',
      ]);
      expect(r.total).toBe(12);
      const byId = new Map(r.conversations.map((c) => [c.id, c]));
      expect(byId.get('alpha')).toEqual({
        id: 'alpha', turns: 2, calls: 3, inputTokens: 60, outputTokens: 20, errors: 1,
        firstAt: new Date(T(10, 0)), lastAt: new Date(T(10, 30)), firstTraceId: 'cv-a1', firstProjectId: C1, projectIds: [C1], sampled: false,
      });
      expect(byId.get('beta')).toEqual({
        id: 'beta', turns: 1, calls: 7, inputTokens: 16, outputTokens: 13.5, errors: 0,
        firstAt: new Date(T(10, 15, 1)), lastAt: new Date(T(10, 15, 9)), firstTraceId: 'cv-b1', firstProjectId: C1, projectIds: [C1], sampled: false,
      });
      expect(byId.get('gamma')).toEqual({
        id: 'gamma', turns: 3, calls: 3, inputTokens: 6, outputTokens: 6, errors: 3,
        firstAt: new Date(T(11, 0)), lastAt: new Date(T(11, 5)), firstTraceId: 'cv-g1', firstProjectId: C1, projectIds: [C1], sampled: true,
      });
      expect(byId.get('delta')).toMatchObject({ turns: 1, calls: 1, inputTokens: 3, outputTokens: 3, firstTraceId: 'cv-de' });
      expect(byId.get('epsilon')).toMatchObject({ turns: 1, calls: 1, inputTokens: 4, outputTokens: 4, firstTraceId: 'cv-de' });
      expect(byId.get('omega')).toMatchObject({ turns: 1, calls: 1, inputTokens: 9, outputTokens: 9, errors: 0, sampled: false });
    });

    it('SC02 the service filter restricts the spans read, not only the conversations', async () => {
      const worker = await main({ service: 'worker' });
      expect(worker.conversations).toEqual([
        { id: 'omega', turns: 1, calls: 1, inputTokens: 9, outputTokens: 9, errors: 0, firstAt: new Date(T(11, 30)), lastAt: new Date(T(11, 30)), firstTraceId: 'cv-o', firstProjectId: C1, projectIds: [C1], sampled: false },
        { id: 'alpha', turns: 1, calls: 0, inputTokens: 0, outputTokens: 0, errors: 1, firstAt: new Date(T(10, 0, 3)), lastAt: new Date(T(10, 0, 3)), firstTraceId: 'cv-a1', firstProjectId: C1, projectIds: [C1], sampled: false },
      ]);
      expect(worker.total).toBe(2);
      const api = await main({ service: ['api'] });
      expect(api.total).toBe(11);
      expect(api.conversations.find((c) => c.id === 'alpha')).toMatchObject({ turns: 2, calls: 3, errors: 0 });
      const both = await main({ service: ['api', 'worker'] });
      expect(both.conversations).toEqual((await main()).conversations);
      expect((await main({ service: 'nope' })).conversations).toEqual([]);
      expect((await main({ service: '' })).total).toBe(12);
    });

    it('SC03 search: case-insensitive substring, wildcards and quotes are plain characters', async () => {
      const search = async (q: string) => ids((await main({ search: q })).conversations);
      expect(await search('ALPHA')).toEqual(['alpha']);
      expect(await search('lph')).toEqual(['alpha']);
      expect(await search('upper')).toEqual([SPECIAL.upper]);
      expect(await search('%')).toEqual([SPECIAL.percent]);
      expect(await search('_')).toEqual([SPECIAL.percent]);
      expect(await search('\\')).toEqual([SPECIAL.percent]);
      expect(await search('100%_')).toEqual([SPECIAL.percent]);
      expect(await search('100')).toEqual([SPECIAL.decoy, SPECIAL.percent]);
      expect(await search('q"u')).toEqual([SPECIAL.quote]);
      expect(await search("it's")).toEqual([SPECIAL.apostrophe]);
      expect(await search('ünï')).toEqual([SPECIAL.unicode]);
      expect(await search('😀')).toEqual([SPECIAL.unicode]);
      expect(await search('.*')).toEqual([]);
      expect(await search('')).toHaveLength(12);
      const found = await main({ search: 'a', limit: 100 });
      expect(found.total).toBe(found.conversations.length);
    });

    it('SC04 ids that are not non-empty strings are no conversation, nested paths neither', async () => {
      const r = await main({ search: 'ignored' });
      expect(r).toEqual({ conversations: [], total: 0 });
      expect((await main({ search: 'nested' })).total).toBe(0);
    });

    it('SC05 sort by lastAt, turns, tokens and errors, both ways, ties by id in byte order', async () => {
      const sorted = async (sortBy: SpanConversationsParams['sortBy'], sortOrder?: 'asc' | 'desc') =>
        ids((await list('c2', C2_SPANS, C2, { sortBy, sortOrder })).conversations);
      expect(await sorted(undefined)).toEqual(['Z-up', 'c-a', 'c-b', 'c-c', 'c-e', 'c-d']);
      expect(await sorted('lastAt', 'asc')).toEqual(['c-d', 'Z-up', 'c-a', 'c-b', 'c-c', 'c-e']);
      expect(await sorted('turns')).toEqual(['c-d', 'c-a', 'c-b', 'Z-up', 'c-c', 'c-e']);
      expect(await sorted('turns', 'asc')).toEqual(['Z-up', 'c-c', 'c-e', 'c-a', 'c-b', 'c-d']);
      expect(await sorted('tokens')).toEqual(['c-e', 'c-a', 'c-b', 'c-d', 'Z-up', 'c-c']);
      expect(await sorted('tokens', 'asc')).toEqual(['Z-up', 'c-c', 'c-d', 'c-a', 'c-b', 'c-e']);
      expect(await sorted('errors')).toEqual(['Z-up', 'c-a', 'c-c', 'c-e', 'c-b', 'c-d']);
      expect(await sorted('errors', 'asc')).toEqual(['c-b', 'c-d', 'Z-up', 'c-a', 'c-c', 'c-e']);
      const all = await list('c2', C2_SPANS, C2);
      expect(all.conversations.find((c) => c.id === 'c-d')).toMatchObject({ turns: 3, inputTokens: 4, outputTokens: 2, firstTraceId: 'sd1' });
    });

    it('SC06 limit, offset and total', async () => {
      const page = async (params: Partial<SpanConversationsParams>) => list('c5', C5_SPANS, C5, params);
      const all = await page({});
      expect(all.total).toBe(7);
      expect(ids(all.conversations)).toEqual(['page-6', 'page-5', 'page-4', 'page-3', 'page-2', 'page-1', 'page-0']);
      const second = await page({ limit: 3, offset: 2 });
      expect(ids(second.conversations)).toEqual(['page-4', 'page-3', 'page-2']);
      expect(second.total).toBe(7);
      expect(ids((await page({ limit: 3, offset: 6 })).conversations)).toEqual(['page-0']);
      expect(await page({ offset: 7 })).toEqual({ conversations: [], total: 7 });
      expect((await page({ limit: 1000 })).conversations).toHaveLength(7);
      expect((await page({ limit: 0 })).conversations).toHaveLength(1);
      expect(ids((await page({ limit: 2, sortBy: 'lastAt', sortOrder: 'asc', offset: 1 })).conversations)).toEqual(['page-1', 'page-2']);
      await expect(page({ offset: 10_001 })).rejects.toThrow(RangeError);
      await expect(page({ offset: -1 })).rejects.toThrow(RangeError);
    });

    it('SC07 the same id in two projects is two conversations', async () => {
      const a = await list('shared', SHARED_SPANS, C6);
      expect(a.conversations).toHaveLength(1);
      expect(a.conversations[0]).toMatchObject({ id: 'shared', turns: 2, calls: 2, inputTokens: 15, outputTokens: 15, firstTraceId: 'cv-sh1' });
      const b = await list('shared', SHARED_SPANS, C7);
      expect(ids(b.conversations)).toEqual(['other', 'shared']);
      expect(b.conversations[1]).toMatchObject({ id: 'shared', turns: 1, inputTokens: 1, firstTraceId: 'cv-sh3' });
      expect((await turnsOf('shared', SHARED_SPANS, C6, 'shared')).turns.map((t) => t.traceId)).toEqual(['cv-sh1', 'cv-sh2']);
      expect((await turnsOf('shared', SHARED_SPANS, C7, 'shared')).turns.map((t) => t.traceId)).toEqual(['cv-sh3']);
      expect(await list('shared', SHARED_SPANS, project(99))).toEqual({ conversations: [], total: 0 });
    });

    it('SC08 the range is inclusive on both edges', async () => {
      const r = await list('c4', C4_SPANS, C4, EDGE);
      expect(ids(r.conversations)).toEqual(['edge-to', 'edge-from', 'edge-span']);
      expect(r.total).toBe(3);
      expect(r.conversations[2]).toMatchObject({ calls: 1, inputTokens: 1, firstAt: EDGE.from, firstTraceId: 'ce-s2' });
      const wide = await list('c4', C4_SPANS, C4, { from: new Date(T(9, 0)), to: new Date(T(11, 0)) });
      expect(wide.total).toBe(5);
      expect(wide.conversations.find((c) => c.id === 'edge-span')).toMatchObject({ turns: 2, calls: 2, inputTokens: 6 });
      const turns = await turnsOf('c4', C4_SPANS, C4, 'edge-span', EDGE);
      expect(turns.turns.map((t) => [t.traceId, iso(t.startedAt.getTime())])).toEqual([['ce-s2', iso(T(10, 0))]]);
      expect((await turnsOf('c4', C4_SPANS, C4, 'edge-span', { from: new Date(T(9, 59, 59, 999)), to: new Date(T(9, 59, 59, 999)) })).total).toBe(1);
    });

    it('SC09 total stops at 10,000 conversations', async () => {
      const r = await list('c9', C9_SPANS, C9, { to: new Date(CAP_BASE + 11_000_000), limit: 100 });
      expect(r.total).toBe(10_000);
      expect(r.conversations).toHaveLength(100);
    });

    it('SC10 turns of a conversation, ascending, each with its own numbers', async () => {
      const alpha = await mainTurns('alpha');
      expect(alpha).toEqual({
        total: 2,
        summary: {
          turns: 2, calls: 3, inputTokens: 60, outputTokens: 20, errors: 1,
          firstAt: new Date(T(10, 0)), lastAt: new Date(T(10, 30)), sampled: false,
        },
        turns: [
          { projectId: C1, traceId: 'cv-a1', startedAt: new Date(T(10, 0)), calls: 2, inputTokens: 30, outputTokens: 12, errors: 1, sampled: false },
          { projectId: C1, traceId: 'cv-a2', startedAt: new Date(T(10, 30)), calls: 1, inputTokens: 30, outputTokens: 8, errors: 0, sampled: false },
        ],
      });
      const gamma = await mainTurns('gamma');
      expect(gamma.turns.map((t) => [t.traceId, t.sampled, t.errors])).toEqual([['cv-g1', false, 1], ['cv-g2', false, 1], ['cv-g3', true, 1]]);
      expect((await mainTurns('delta')).turns).toEqual([
        { projectId: C1, traceId: 'cv-de', startedAt: new Date(T(11, 10)), calls: 1, inputTokens: 3, outputTokens: 3, errors: 0, sampled: false },
      ]);
      expect((await mainTurns('epsilon')).turns[0]).toMatchObject({ startedAt: new Date(T(11, 10, 1)), inputTokens: 4 });
      expect((await mainTurns(SPECIAL.percent)).turns.map((t) => t.traceId)).toEqual(['cv-s2']);
      expect((await mainTurns(SPECIAL.quote)).total).toBe(1);
      expect((await mainTurns(SPECIAL.unicode)).total).toBe(1);
      expect((await mainTurns('100%')).total).toBe(0);
      expect((await mainTurns('ALPHA')).total).toBe(0);
      expect(await mainTurns('nothing here')).toEqual({ turns: [], total: 0, summary: null });
      expect(await mainTurns('alpha', { from: new Date(T(12, 0)), to: new Date(T(12, 30)) })).toEqual({ turns: [], total: 0, summary: null });
    });

    it('SC11 more turns than the limit: the last ones, ascending, with the real total', async () => {
      const some = await turnsOf('c8', C8_SPANS, C8, 'long', { limit: 3 });
      expect(some.total).toBe(5);
      expect(some.turns.map((t) => t.traceId)).toEqual(['lt-2', 'lt-3', 'lt-4']);
      const huge = await turnsOf('c8', C8_SPANS, C8, 'huge');
      expect(huge.total).toBe(HUGE);
      expect(huge.turns).toHaveLength(1000);
      expect(huge.turns[0].traceId).toBe('ht-0005');
      // The summary covers every turn, not only the thousand returned.
      expect(huge.summary).toEqual({
        turns: HUGE, calls: HUGE, inputTokens: HUGE, outputTokens: HUGE, errors: 0,
        firstAt: new Date(T(11, 0)), lastAt: new Date(T(11, 0) + (HUGE - 1) * 1000), sampled: false,
      });
      expect(huge.turns[999].traceId).toBe(`ht-${HUGE - 1}`);
      expect((await turnsOf('c8', C8_SPANS, C8, 'huge', { limit: 2000 })).turns).toHaveLength(1000);
      expect((await turnsOf('c8', C8_SPANS, C8, 'huge', { limit: 1 })).turns.map((t) => t.traceId)).toEqual([`ht-${HUGE - 1}`]);
    });

    it('SC12 turns and list agree', async () => {
      const r = await main({ limit: 100 });
      for (const c of r.conversations) {
        const turns = await mainTurns(c.id);
        expect(turns.total, c.id).toBe(c.turns);
        expect(turns.summary, c.id).toEqual({
          turns: c.turns, calls: c.calls, inputTokens: c.inputTokens, outputTokens: c.outputTokens, errors: c.errors,
          firstAt: c.firstAt, lastAt: c.lastAt, sampled: c.sampled,
        });
        expect(turns.turns.reduce((n, t) => n + t.calls, 0), c.id).toBe(c.calls);
        expect(turns.turns.reduce((n, t) => n + t.inputTokens, 0), c.id).toBe(c.inputTokens);
        expect(turns.turns.reduce((n, t) => n + t.outputTokens, 0), c.id).toBe(c.outputTokens);
        expect(turns.turns.reduce((n, t) => n + t.errors, 0), c.id).toBe(c.errors);
        expect(turns.turns[0].traceId, c.id).toBe(c.firstTraceId);
        expect(turns.turns.some((t) => t.sampled), c.id).toBe(c.sampled);
      }
    });

    it('SC25 filters by service, model and errors keep whole conversations', async () => {
      const all = (await main({ limit: 500 })).conversations;
      const only = (...wanted: string[]) => all.filter((c) => wanted.includes(c.id));
      const worker = await main({ hasService: 'worker' });
      expect(worker.conversations).toEqual(only('alpha', 'omega'));
      expect(worker.total).toBe(2);
      // The numbers of alpha are those of all its spans, not only of the worker's.
      expect(worker.conversations.find((c) => c.id === 'alpha')).toMatchObject({ turns: 2, calls: 3 });
      expect((await main({ hasService: ['worker', 'nobody'] })).total).toBe(2);
      const errors = await main({ hasErrors: true });
      expect(errors.conversations).toEqual(only('alpha', 'gamma'));
      expect(errors.total).toBe(2);
      expect((await main({ hasErrors: true, hasService: 'worker' })).conversations).toEqual(only('alpha'));
      expect((await main({ hasErrors: true, search: 'gam' })).conversations).toEqual(only('gamma'));
      expect((await main({ hasService: 'nobody' })).total).toBe(0);
      expect((await main({ hasErrors: false })).total).toBe(all.length);

      const model = async (name: string, params: Partial<SpanConversationsParams> = {}) =>
        ids((await list('u1', U1_SPANS, U1, { model: name, ...params })).conversations).sort();
      expect(await model('claude-x')).toEqual(['m']);
      // The response model wins over the requested one, as getSpanModels names them.
      expect(await model('gpt-4o-2024-08-06')).toEqual(['m']);
      expect(await model('gem')).toEqual(['m']);
      expect(await model('embed')).toEqual(['m']);
      expect(await model('k')).toEqual(['cache']);
      expect(await model('GEM')).toEqual([]);
      expect(await model("it's")).toEqual([]);
      expect((await list('u1', U1_SPANS, U1, { model: 'r' })).total).toBe(5);
      expect(await model('k', { hasErrors: true })).toEqual([]);
      expect((await list('shared', SHARED_SPANS, [C6, C7], { hasService: 'api' })).total).toBe(2);
    });

    it('SC26 sort by model calls, and more conversations than a page in one read', async () => {
      const byCalls = (await main({ sortBy: 'calls', limit: 500 })).conversations;
      expect(byCalls.map((c) => c.calls)).toEqual(byCalls.map((c) => c.calls).sort((a, b) => b - a));
      expect(byCalls[0].id).toBe('beta');
      expect((await main({ sortBy: 'calls', sortOrder: 'asc', limit: 500 })).conversations.at(-1)?.id).toBe('beta');
      expect((await list('c9', C9_SPANS, project(9), { limit: 500 })).conversations).toHaveLength(500);
    });

    it('SC27 the first model calls of named conversations in named traces, three at most each', async () => {
      const many = [1, 2, 3, 4, 5].map((i) => chat(project(12), `op${i}`, 'ot-1', T(10, i), 'busy', i, i));
      const spans: SpanRecord[] = [
        // Not a call, and earlier than every call.
        inConv(project(12), 'op0', 'ot-1', T(10, 0), 'busy', { 'gen_ai.operation.name': 'execute_tool' }),
        ...many,
        chat(project(12), 'oq1', 'ot-2', T(10, 0), 'quiet', 1, 1, { events: [{ name: 'gen_ai.user.message', attributes: { content: 'hi' } }] }),
        chat(project(12), 'oq2', 'ot-3', T(10, 1), 'quiet', 1, 1),
      ];
      await seed('openings', spans);
      const read = (conversationIds: string[], traceIds: string[], projectId: string | string[] = project(12)) =>
        ctx.subject().getSpanConversationOpenings({ projectId, ...RANGE, conversationIds, traceIds });
      const busy = await read(['busy'], ['ot-1']);
      expect(busy.map((o) => [o.conversationId, o.traceId, o.projectId, o.attributes?.['gen_ai.usage.input_tokens']]))
        .toEqual([1, 2, 3].map((i) => ['busy', 'ot-1', project(12), i]));
      const [quiet, ...rest] = await read(['quiet', 'nobody'], ['ot-2']);
      expect(rest).toEqual([]);
      expect(quiet.events).toEqual([{ name: 'gen_ai.user.message', attributes: { content: 'hi' } }]);
      expect(await read([], ['ot-1'])).toEqual([]);
      expect(await read(['busy'], [])).toEqual([]);
      expect(await read(['busy'], ['ot-1'], project(99))).toEqual([]);
    });

    it('SC28 two conversations in one trace: each counts only its own spans', async () => {
      const P = project(13);
      const spans: SpanRecord[] = [
        span(P, 'w0', 'both', T(10, 0)),
        chat(P, 'wa1', 'both', T(10, 1), 'first', 1, 2),
        chat(P, 'wa2', 'both', T(10, 2), 'first', 3, 4),
        chat(P, 'wb1', 'both', T(10, 3), 'second', 100, 200, { statusCode: 'ERROR' }),
        span(P, 'wt', 'both', T(10, 4), { statusCode: 'ERROR', attributes: { 'gen_ai.operation.name': 'execute_tool' } }),
      ];
      const listed = await list('both', spans, P);
      expect(listed.conversations.map((c) => [c.id, c.turns, c.calls, c.inputTokens, c.outputTokens, c.errors])).toEqual([
        ['second', 1, 1, 100, 200, 1],
        ['first', 1, 2, 4, 6, 0],
      ]);
      const own = await turnsOf('both', spans, P, 'first');
      expect(own.turns.map((t) => [t.calls, t.inputTokens, t.outputTokens, t.errors])).toEqual([[2, 4, 6, 0]]);
      expect(own.summary).toMatchObject({ calls: 2, inputTokens: 4, outputTokens: 6, errors: 0, lastAt: new Date(T(10, 2)) });
      const rows = await ctx.subject().getSpanTokenUsage({ projectId: P, ...RANGE, conversationIds: ['first'], groupByTrace: true, contextThresholds: [] });
      expect(rows.map((r) => [r.conversationId, r.calls, r.inputTokens, r.outputTokens])).toEqual([['first', 2, 4, 6]]);
      const calls = await ctx.subject().getSpanConversationOpenings({ projectId: P, ...RANGE, conversationIds: ['first'], traceIds: ['both'] });
      expect(calls.map((c) => c.conversationId)).toEqual(['first', 'first']);
    });

    it('SC13 invalid parameters are refused', async () => {
      await seed('c1', C1_SPANS);
      const subject = ctx.subject();
      const base = { projectId: C1, ...RANGE };
      await expect(subject.getSpanConversations({ ...base, from: new Date(T(12)), to: new Date(T(11)) })).rejects.toThrow(RangeError);
      await expect(subject.getSpanConversations({ ...base, from: new Date(T(0)), to: new Date(T(0) + 32 * 86_400_000) })).rejects.toThrow(RangeError);
      await expect(subject.getSpanConversations({ ...base, projectId: '' })).rejects.toThrow(RangeError);
      await expect(subject.getSpanConversations({ ...base, sortBy: 'id' as 'turns' })).rejects.toThrow(RangeError);
      await expect(subject.getSpanConversations({ ...base, sortOrder: 'up' as 'asc' })).rejects.toThrow(RangeError);
      await expect(subject.getSpanConversationTurns({ ...base, conversationId: '' })).rejects.toThrow(RangeError);
      await expect(subject.getSpanConversationTurns({ ...base, conversationId: 'x'.repeat(501) })).rejects.toThrow(RangeError);
      await expect(subject.getSpanConversations({ ...base, projectId: [] })).rejects.toThrow(RangeError);
      await expect(subject.getSpanConversationTurns({ ...base, projectId: [C1, ''], conversationId: 'alpha' })).rejects.toThrow(RangeError);
    });

    it('SC14 several projects: one conversation per id across them, each turn with its project', async () => {
      const both = await list('shared', SHARED_SPANS, [C7, C6]);
      expect(ids(both.conversations)).toEqual(['other', 'shared']);
      expect(both.total).toBe(2);
      expect(both.conversations[1]).toEqual({
        id: 'shared', turns: 3, calls: 3, inputTokens: 16, outputTokens: 16, errors: 0,
        firstAt: new Date(T(10, 0)), lastAt: new Date(T(10, 7)), firstTraceId: 'cv-sh1', firstProjectId: C6, projectIds: [C6, C7], sampled: false,
      });
      expect(both.conversations[0]).toMatchObject({ id: 'other', turns: 1, firstProjectId: C7, projectIds: [C7] });
      const turns = await turnsOf('shared', SHARED_SPANS, [C6, C7], 'shared');
      expect(turns.total).toBe(3);
      expect(turns.turns.map((t) => [t.projectId, t.traceId])).toEqual([[C6, 'cv-sh1'], [C6, 'cv-sh2'], [C7, 'cv-sh3']]);
      expect(turns.summary).toMatchObject({ turns: 3, calls: 3, inputTokens: 16, outputTokens: 16 });
      // A list of one reads as the single project.
      expect(await list('shared', SHARED_SPANS, [C6])).toEqual(await list('shared', SHARED_SPANS, C6));
      expect(await list('shared', SHARED_SPANS, [C6, C6])).toEqual(await list('shared', SHARED_SPANS, C6));
      expect(await turnsOf('shared', SHARED_SPANS, [C7], 'shared')).toEqual(await turnsOf('shared', SHARED_SPANS, C7, 'shared'));
    });

    it('SC15 the same trace id in two projects is two turns, ties broken by project id', async () => {
      const r = await list('twin', TWIN_SPANS, [C11, C10]);
      expect(r.conversations).toEqual([{
        id: 'twin', turns: 3, calls: 3, inputTokens: 7, outputTokens: 7, errors: 1,
        firstAt: new Date(T(10, 0)), lastAt: new Date(T(10, 1)), firstTraceId: 'tw-1', firstProjectId: C10, projectIds: [C10, C11], sampled: false,
      }]);
      const turns = await turnsOf('twin', TWIN_SPANS, [C10, C11], 'twin');
      expect(turns.turns).toEqual([
        { projectId: C10, traceId: 'tw-1', startedAt: new Date(T(10, 0)), calls: 1, inputTokens: 1, outputTokens: 1, errors: 1, sampled: false },
        { projectId: C11, traceId: 'tw-1', startedAt: new Date(T(10, 0)), calls: 1, inputTokens: 2, outputTokens: 2, errors: 0, sampled: false },
        { projectId: C11, traceId: 'tw-2', startedAt: new Date(T(10, 1)), calls: 1, inputTokens: 4, outputTokens: 4, errors: 0, sampled: false },
      ]);
      expect(turns.total).toBe(3);
      expect(turns.summary).toEqual({
        turns: 3, calls: 3, inputTokens: 7, outputTokens: 7, errors: 1, firstAt: new Date(T(10, 0)), lastAt: new Date(T(10, 1)), sampled: false,
      });
      // The last turns when the limit cuts: the project breaks the tie there too.
      expect((await turnsOf('twin', TWIN_SPANS, [C10, C11], 'twin', { limit: 2 })).turns.map((t) => [t.projectId, t.traceId]))
        .toEqual([[C11, 'tw-1'], [C11, 'tw-2']]);
      expect((await list('twin', TWIN_SPANS, C11)).conversations[0]).toMatchObject({ turns: 2, firstTraceId: 'tw-1', firstProjectId: C11 });
    });

    const usage = async (name: string, spans: SpanRecord[], params: Partial<SpanTokenUsageParams> & Pick<SpanTokenUsageParams, 'projectId' | 'conversationIds'>) => {
      await seed(name, spans);
      const rows = await ctx.subject().getSpanTokenUsage({ ...RANGE, groupByTrace: false, contextThresholds: [], ...params });
      const key = (r: SpanTokenUsage) => [r.conversationId, r.projectId, r.traceId ?? '', r.model ?? '', r.provider ?? '', r.day, r.contextBand].join('|');
      return [...rows].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
    };
    const row = (over: Partial<SpanTokenUsage>): SpanTokenUsage => ({
      conversationId: '', projectId: '', traceId: null, model: null, provider: null, day: '2026-01-09', contextBand: 0,
      calls: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, hasUnpricedTokens: false, callsWithoutUsage: 0, cacheOutsideInput: false,
      ...over,
    });

    it('SC16 token usage by model and provider: model calls and embeddings, no other span', async () => {
      const rows = await usage('u1', U1_SPANS, { projectId: U1, conversationIds: ['m'] });
      const m = (over: Partial<SpanTokenUsage>) => row({ conversationId: 'm', projectId: U1, ...over });
      expect(rows).toEqual([
        m({ model: 'claude-x', provider: 'anthropic', inputTokens: 7, outputTokens: 3 }),
        m({ model: 'embed', provider: 'openai', inputTokens: 1000 }),
        m({ model: 'gem', provider: 'gcp.gemini', inputTokens: 5, outputTokens: 5 }),
        m({ model: 'gpt-4o-2024-08-06', provider: 'openai', calls: 2, inputTokens: 101, outputTokens: 12 }),
        m({ inputTokens: 9, outputTokens: 9 }),
      ]);
      // The conversation numbers of today do not move: the embedding is no call and adds no token there.
      const [c] = (await list('u1', U1_SPANS, U1, { search: 'm' })).conversations.filter((x) => x.id === 'm');
      expect(c).toMatchObject({ calls: 5, inputTokens: 122, outputTokens: 29 });
    });

    it('SC17 cached tokens leave the input of their call, unless they exceed it', async () => {
      const rows = await usage('u1', U1_SPANS, { projectId: U1, conversationIds: ['cache'] });
      // c1: 100-60-10=30; c2 reports more cached (84) than input (5), so its input did not include them: 5; c3: 50-3=47; c4: 30-2=28.
      expect(rows).toEqual([
        row({ conversationId: 'cache', projectId: U1, model: 'k', provider: 'p', calls: 4, inputTokens: 110, outputTokens: 4, cacheReadTokens: 140, cacheWriteTokens: 19, cacheOutsideInput: true }),
      ]);
    });

    it('SC18 tokens with no price of their own and calls with no token counts are marked', async () => {
      const flags = await usage('u1', U1_SPANS, { projectId: U1, conversationIds: ['flag-reasoning', 'flag-audio-in', 'flag-audio-out', 'flag-zero'] });
      expect(flags.map((r) => [r.conversationId, r.hasUnpricedTokens])).toEqual([
        ['flag-audio-in', true], ['flag-audio-out', true], ['flag-reasoning', true], ['flag-zero', false],
      ]);
      const [r] = await usage('u1', U1_SPANS, { projectId: U1, conversationIds: ['nousage'] });
      // n1, n3 (no input), n2 (a chat with no output), n4 and n6 lack counts; the embedding n5 needs no output.
      expect(r).toMatchObject({ calls: 7, callsWithoutUsage: 5, inputTokens: 12, outputTokens: 8, hasUnpricedTokens: false });
    });

    it('SC19 the context band counts the thresholds the input of the call exceeds', async () => {
      const bands = async (contextThresholds: number[]) =>
        (await usage('u2', U2_SPANS, { projectId: U2, conversationIds: ['bands'], contextThresholds }))
          .map((r) => [r.contextBand, r.calls, r.inputTokens, r.cacheReadTokens]);
      // The band is decided on the whole input of one call, cached tokens included.
      expect(await bands([200, 100, 100])).toEqual([[0, 3, 19, 180], [1, 2, 121, 180], [2, 2, 5021, 180]]);
      expect(await bands([])).toEqual([[0, 7, 5161, 540]]);
      expect(await bands([0])).toEqual([[0, 1, 0, 0], [1, 6, 5161, 540]]);
      expect(await bands([1_000_000])).toEqual([[0, 7, 5161, 540]]);
    });

    it('SC24 cached tokens beyond the input are added to it for the context band', async () => {
      const rows = await usage('u9', U9_SPANS, { projectId: U9, conversationIds: ['out'], contextThresholds: [100, 200] });
      // x1: 10 + 150 cached = 160, band 1; x2: 90 + 90 + 40 = 220, band 2; x3: cached equal to the input stays inside it, band 0.
      expect(rows.map((r) => [r.contextBand, r.inputTokens, r.cacheReadTokens, r.cacheWriteTokens, r.cacheOutsideInput])).toEqual([
        [0, 0, 100, 0, false],
        [1, 10, 150, 0, true],
        [2, 90, 90, 40, true],
      ]);
    });

    it('SC20 by UTC day, by trace and by project; only the conversations, projects, services and range asked', async () => {
      const base = { projectId: [U3, U4], conversationIds: ['days'], ...U_DAYS };
      const d = (over: Partial<SpanTokenUsage>) => row({ conversationId: 'days', projectId: U3, model: 'd', provider: 'p', inputTokens: 1, outputTokens: 1, ...over });
      const all = [...U3_SPANS];
      expect(await usage('u3', all, base)).toEqual([
        d({ day: '2026-01-09' }),
        d({ day: '2026-01-10', calls: 2, inputTokens: 2, outputTokens: 2 }),
        d({ projectId: U4, day: '2026-01-10' }),
      ]);
      expect(await usage('u3', all, { ...base, groupByTrace: true })).toEqual([
        d({ traceId: 'u-d1', day: '2026-01-09' }),
        d({ traceId: 'u-d1', day: '2026-01-10' }),
        d({ traceId: 'u-d2', day: '2026-01-10' }),
        d({ projectId: U4, traceId: 'u-d1', day: '2026-01-10' }),
      ]);
      expect((await usage('u3', all, { ...base, service: 'worker' })).map((r) => [r.day, r.calls])).toEqual([['2026-01-10', 1]]);
      expect((await usage('u3', all, { ...base, service: [] })).reduce((n, r) => n + r.calls, 0)).toBe(4);
      expect((await usage('u3', all, { ...base, conversationIds: ['days', 'other', 'days'] })).map((r) => r.conversationId)).toEqual(['days', 'days', 'days', 'other']);
      const edge = { from: new Date(DAY(10, 0)), to: new Date(DAY(10, 12)) };
      expect((await usage('u3', all, { ...base, projectId: U3, ...edge })).map((r) => [r.day, r.calls])).toEqual([['2026-01-10', 2]]);
      expect(await usage('u3', all, { ...base, conversationIds: [] })).toEqual([]);
      expect(await usage('u3', all, { ...base, conversationIds: ['nobody', "it's", 'q"uote'] })).toEqual([]);
      expect(await usage('u3', all, { ...base, projectId: project(99) })).toEqual([]);
    });

    it('SC21 a page of conversations in one read', async () => {
      const ids100 = Array.from({ length: 100 }, (_, i) => `page-${i}`);
      const rows = await usage('u8', U8_SPANS, { projectId: U8, conversationIds: ids100 });
      expect(rows).toHaveLength(300);
      expect(rows.reduce((n, r) => n + r.calls, 0)).toBe(3000);
      expect(rows.reduce((n, r) => n + r.inputTokens, 0)).toBe(6000);
    });

    it('SC22 token usage refuses invalid parameters', async () => {
      await seed('u3', U3_SPANS);
      const base = { projectId: U3, ...U_DAYS, conversationIds: ['days'], groupByTrace: false, contextThresholds: [] };
      const read = (over: Partial<SpanTokenUsageParams>) => ctx.subject().getSpanTokenUsage({ ...base, ...over });
      await expect(read({ projectId: '' })).rejects.toThrow(RangeError);
      await expect(read({ projectId: [] })).rejects.toThrow(RangeError);
      await expect(read({ from: new Date(DAY(11, 0)), to: new Date(DAY(10, 0)) })).rejects.toThrow(RangeError);
      await expect(read({ to: new Date(DAY(9, 0) + 32 * 86_400_000) })).rejects.toThrow(RangeError);
      await expect(read({ conversationIds: [''] })).rejects.toThrow(RangeError);
      await expect(read({ conversationIds: ['x'.repeat(501)] })).rejects.toThrow(RangeError);
      await expect(read({ conversationIds: Array.from({ length: 101 }, (_, i) => `i${i}`) })).rejects.toThrow(RangeError);
      await expect(read({ contextThresholds: [-1] })).rejects.toThrow(RangeError);
      await expect(read({ contextThresholds: [1.5] })).rejects.toThrow(RangeError);
      await expect(read({ contextThresholds: [Number.NaN] })).rejects.toThrow(RangeError);
      await expect(read({ contextThresholds: Array.from({ length: 257 }, (_, i) => i) })).rejects.toThrow(RangeError);
    });

    it('SC23 the models seen, inside conversations or not', async () => {
      await seed('u6', U6_SPANS);
      const models = async (projectId: string | string[]) =>
        [...(await ctx.subject().getSpanModels({ projectId, ...RANGE }))].sort((a, b) => (`${a.model}|${a.provider}` < `${b.model}|${b.provider}` ? -1 : 1));
      expect(await models(U6)).toEqual([
        { provider: 'openai', model: 'a', calls: 2 },
        { provider: 'sys', model: 'res', calls: 1 },
      ]);
      expect((await models([U6, U7])).map((m) => m.model)).toEqual(['a', 'hidden', 'res']);
      expect(await models(project(99))).toEqual([]);
      const span8 = { projectId: U6, from: new Date(T(10, 0)), to: new Date(T(10, 0) + 8 * 86_400_000) };
      await expect(ctx.subject().getSpanModels(span8)).rejects.toThrow(RangeError);
    });
  });
}
