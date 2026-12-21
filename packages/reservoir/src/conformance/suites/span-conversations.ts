// getSpanConversations and getSpanConversationTurns conformance (1.9
// conversations): spans of the projects read sharing a non-empty string
// `gen_ai.conversation.id` attribute, their turns (traces), model calls,
// tokens, errors, sort orders with byte-order ties, paging, the capped total,
// the inclusive `time` range and project isolation. Every case reads its own
// projects.

import { describe, expect, it } from 'vitest';
import type { SpanConversation, SpanConversationsParams, SpanConversationTurnsParams, SpanRecord } from '../../core/types.js';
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
  });
}
