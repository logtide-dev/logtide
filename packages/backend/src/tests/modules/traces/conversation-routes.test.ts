import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { QueryTimeoutError } from '@logtide/reservoir';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { createTestContext, createTestOrganization, createTestProject, createTestSpan } from '../../helpers/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { tracesService } from '../../../modules/traces/service.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TIMEOUT_MESSAGE = 'This query took too long. Narrow the time range or remove the group-by.';
const CONV = 'gen_ai.conversation.id';

const messages = (...list: Array<[string, string]>) =>
  JSON.stringify(list.map(([role, content]) => ({ role, parts: [{ type: 'text', content }] })));

describe('Conversation routes', () => {
  let app: any;
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  let key: string;
  let now: number;
  let seq: number;

  const win = (extra: Record<string, unknown> = {}) => ({
    projectId: ctx.project.id,
    from: new Date(now - HOUR).toISOString(),
    to: new Date(now + HOUR).toISOString(),
    ...extra,
  });
  const list = (query: Record<string, unknown> = {}) =>
    request(app.server).get('/api/v1/spans/conversations').query(win(query) as any).set('x-api-key', key);
  const turns = (id: string, query: Record<string, unknown> = {}) =>
    request(app.server).get('/api/v1/spans/conversations/turns').query(win({ id, ...query }) as any).set('x-api-key', key);

  /** A span at `now` plus `at` minutes. */
  const span = (at: number, o: Parameters<typeof createTestSpan>[0] = {}) =>
    createTestSpan({
      projectId: ctx.project.id,
      organizationId: ctx.organization.id,
      startTime: new Date(now + at * MINUTE),
      spanId: `sp${String(++seq).padStart(4, '0')}`,
      ...o,
    });
  /** A model call of conversation `id` in trace `traceId`. */
  const call = (at: number, id: string, traceId: string, attributes: Record<string, unknown> = {}, o: Parameters<typeof createTestSpan>[0] = {}) =>
    span(at, {
      traceId,
      operationName: 'chat gpt',
      attributes: { [CONV]: id, 'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': 10, 'gen_ai.usage.output_tokens': 5, ...attributes },
      ...o,
    });

  beforeEach(async () => {
    if (!app) {
      app = await build();
      await app.ready();
    }
    ctx = await createTestContext();
    key = ctx.apiKey.plainKey;
    now = Date.now();
    seq = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  describe('GET /api/v1/spans/conversations', () => {
    it('is 401 without auth', async () => {
      await request(app.server).get('/api/v1/spans/conversations').query(win() as any).expect(401);
      await request(app.server).get('/api/v1/spans/conversations/turns').query(win({ id: 'c' }) as any).expect(401);
    });

    it('lists conversations with their numbers and the first user message', async () => {
      await call(0, 'alpha', 'ta1', { 'gen_ai.input.messages': messages(['system', 'be brief'], ['user', '  what is\n\n the   weather? ']) });
      await call(1, 'alpha', 'ta1', { 'gen_ai.input.messages': messages(['user', 'later question']) }, { statusCode: 'ERROR' });
      await call(10, 'alpha', 'ta2', { 'gen_ai.input.messages': messages(['user', 'second turn']) });
      await call(5, 'beta', 'tb1');
      await span(6, { traceId: 'ta1', operationName: 'GET /x' });

      const res = (await list().expect(200)).body;
      expect(res.total).toBe(2);
      expect(res.conversations.map((c: any) => c.id)).toEqual(['alpha', 'beta']);
      const alpha = res.conversations[0];
      expect(alpha).toEqual({
        id: 'alpha', turns: 2, calls: 3, inputTokens: 30, outputTokens: 15, errors: 1,
        firstAt: new Date(now).toISOString(), lastAt: new Date(now + 10 * MINUTE).toISOString(),
        sampled: false, preview: 'what is the weather?',
        projectIds: [ctx.project.id], firstProjectId: ctx.project.id,
        cost: expect.any(Object),
      });
      expect(res.conversations[1].preview).toBeNull();
      expect(res.conversations[1]).not.toHaveProperty('firstTraceId');
    });

    it('cuts the preview at 200 characters', async () => {
      await call(0, 'long', 'tl', { 'gen_ai.input.messages': messages(['user', 'x'.repeat(500)]) });
      const [c] = (await list().expect(200)).body.conversations;
      expect(c.preview).toBe('x'.repeat(200));
    });

    it('reads the previews of a whole page in one read, not one per row', async () => {
      for (let i = 0; i < 5; i++) await call(i, `c${i}`, `tc${i}`, { 'gen_ai.input.messages': messages(['user', `question ${i}`]) });
      const q = vi.spyOn(reservoir, 'getSpanConversationOpenings');
      const s = vi.spyOn(tracesService, 'getTraceSpans');
      const res = (await list().expect(200)).body;
      expect(res.conversations.map((c: any) => c.preview).sort()).toEqual(['question 0', 'question 1', 'question 2', 'question 3', 'question 4']);
      expect(q).toHaveBeenCalledTimes(1);
      expect(s).not.toHaveBeenCalled();
      expect(q.mock.calls[0][0].projectId).toBe(ctx.project.id);
    });

    it('gives null previews, and still the list, when the messages cannot be read', async () => {
      await call(0, 'alpha', 'ta1', { 'gen_ai.input.messages': messages(['user', 'hello']) });
      vi.spyOn(reservoir, 'getSpanConversationOpenings').mockRejectedValueOnce(new QueryTimeoutError(30_000));
      const res = (await list().expect(200)).body;
      expect(res.total).toBe(1);
      expect(res.conversations[0].preview).toBeNull();
      await call(1, 'broken', 'tb', { 'gen_ai.input.messages': '[{"role":"user","parts":[{"type":"te' });
      const again = (await list().expect(200)).body;
      expect(again.conversations.find((c: any) => c.id === 'broken').preview).toBeNull();
      expect(again.conversations.find((c: any) => c.id === 'alpha').preview).toBe('hello');
    });

    it('sorts, pages and searches', async () => {
      await call(0, 'a-one', 't1');
      await call(1, 'b-two', 't2');
      await call(2, 'b-two', 't3');
      await call(3, 'c%_3', 't4', {}, { statusCode: 'ERROR' });
      const ids = async (q: Record<string, unknown>) => (await list(q).expect(200)).body.conversations.map((c: any) => c.id);
      expect(await ids({})).toEqual(['c%_3', 'b-two', 'a-one']);
      expect(await ids({ sortBy: 'turns' })).toEqual(['b-two', 'a-one', 'c%_3']);
      expect(await ids({ sortBy: 'turns', sortOrder: 'asc' })).toEqual(['a-one', 'c%_3', 'b-two']);
      expect(await ids({ sortBy: 'tokens' })).toEqual(['b-two', 'a-one', 'c%_3']);
      expect(await ids({ sortBy: 'errors' })).toEqual(['c%_3', 'a-one', 'b-two']);
      expect(await ids({ limit: 1, offset: 1 })).toEqual(['b-two']);
      expect((await list({ limit: 1 }).expect(200)).body.total).toBe(3);
      expect(await ids({ q: 'TWO' })).toEqual(['b-two']);
      expect(await ids({ q: '%' })).toEqual(['c%_3']);
      expect(await ids({ q: '_' })).toEqual(['c%_3']);
      expect(await ids({ q: '' })).toHaveLength(3);
    });

    it('searches the first user message as well as the id, over the other filters', async () => {
      const ask = (text: string) => ({ 'gen_ai.input.messages': messages(['system', 'refund policy'], ['user', text]) });
      await call(0, 'one', 't1', ask('Where is  my\n REFUND?'));
      await call(1, 'one', 't1b', ask('second turn about shipping'));
      await call(2, 'two', 't2', ask(`${'x '.repeat(300)}needle at the end`));
      await call(3, 'refund-id', 't3', ask('hello'), { statusCode: 'ERROR' });
      await call(4, 'four', 't4');
      const found = async (query: Record<string, unknown>) => {
        const res = (await list(query).expect(200)).body;
        return { ids: res.conversations.map((c: any) => c.id), total: res.total, capped: res.messagesSearched };
      };
      expect(await found({ q: 'my refund' })).toEqual({ ids: ['one'], total: 1, capped: undefined });
      expect(await found({ q: 'Refund' })).toEqual({ ids: ['refund-id', 'one'], total: 2, capped: undefined });
      expect((await found({ q: 'needle AT' })).ids).toEqual(['two']);
      // Only the first message: a later turn and the system prompt are not it.
      expect((await found({ q: 'shipping' })).ids).toEqual([]);
      expect((await found({ q: 'policy' })).ids).toEqual([]);
      expect((await found({ q: 'refund', hasErrors: true })).ids).toEqual(['refund-id']);
      expect(await found({ q: 'refund', sortBy: 'turns', limit: 1 })).toEqual({ ids: ['one'], total: 2, capped: undefined });
      expect((await found({ q: 'refund', sortBy: 'turns', limit: 1, offset: 1 })).ids).toEqual(['refund-id']);
      const [row] = (await list({ q: 'needle' }).expect(200)).body.conversations;
      expect(row.preview).toBe('x '.repeat(100));
      expect(row.cost).toEqual(expect.any(Object));
    });

    it('says how many messages it searched when there are more conversations', async () => {
      await call(0, 'alpha', 'ta', { 'gen_ai.input.messages': messages(['user', 'hello']) });
      const real = reservoir.getSpanConversations.bind(reservoir);
      vi.spyOn(reservoir, 'getSpanConversations').mockImplementation(async (p) => ({ ...(await real(p)), total: 900 }));
      const res = (await list({ q: 'hello' }).expect(200)).body;
      // As many as the read returned: here the one conversation there is.
      expect(res.messagesSearched).toBe(1);
      expect(res.totalAtLeast).toBe(true);
    });

    it('stops reading messages when a read runs out of time, and says how far it got', async () => {
      await call(0, 'alpha', 'ta', { 'gen_ai.input.messages': messages(['user', 'hello']) });
      const read = vi.spyOn(reservoir, 'getSpanConversationOpenings').mockRejectedValue(new QueryTimeoutError(30_000));
      const res = (await list({ q: 'hello' }).expect(200)).body;
      expect(res).toMatchObject({ total: 0, totalAtLeast: true, messagesSearched: 0 });
      expect(read).toHaveBeenCalledTimes(1);
    });

    it('lists models of the last week of a longer range, and the services of all of it', async () => {
      await call(0, 'a', 'ta', { 'gen_ai.request.model': 'm1' }, { serviceName: 'web' });
      const res = await request(app.server)
        .get('/api/v1/spans/conversations/filters')
        .query(win({ from: new Date(now - 20 * 24 * HOUR).toISOString() }) as any)
        .set('x-api-key', key)
        .expect(200);
      expect(res.body).toEqual({ services: ['web'], models: ['m1'], modelsFrom: new Date(now + HOUR - 7 * 24 * HOUR).toISOString() });
    });

    it('finds the first message of every conversation when the first turns have many calls', async () => {
      for (let i = 0; i < 260; i++) await call(0, 'busy', 'tbusy', {});
      for (let i = 0; i < 260; i++) await call(1, 'busy2', 'tbusy2', {});
      await call(2, 'quiet', 'tq', { 'gen_ai.input.messages': messages(['user', 'find me']) });
      const res = (await list({ q: 'find me' }).expect(200)).body;
      expect(res.conversations.map((c: any) => c.id)).toEqual(['quiet']);
    });

    it('filters by service, model and errors, and sorts by model calls', async () => {
      await call(0, 'a', 'ta', { 'gen_ai.request.model': 'm1' }, { serviceName: 'web' });
      await call(1, 'a', 'ta', {}, { serviceName: 'worker' });
      await call(2, 'b', 'tb', { 'gen_ai.request.model': 'm2' }, { statusCode: 'ERROR', serviceName: 'web' });
      const ids = async (q: Record<string, unknown>) => (await list(q).expect(200)).body.conversations.map((c: any) => c.id);
      expect(await ids({ hasService: 'worker' })).toEqual(['a']);
      expect((await list({ hasService: 'worker' }).expect(200)).body.conversations[0].calls).toBe(2);
      expect(await ids({ model: 'm2' })).toEqual(['b']);
      expect(await ids({ hasErrors: true })).toEqual(['b']);
      expect(await ids({ sortBy: 'calls' })).toEqual(['a', 'b']);
      const res = await request(app.server).get('/api/v1/spans/conversations/filters').query(win() as any).set('x-api-key', key).expect(200);
      expect(res.body).toEqual({ services: ['web', 'worker'], models: ['m1', 'm2'] });
    });

    it('restricts the spans read to the services asked for', async () => {
      await call(0, 'alpha', 't1', {}, { serviceName: 'api' });
      await span(1, { traceId: 't1', serviceName: 'worker', attributes: { [CONV]: 'alpha', 'gen_ai.operation.name': 'execute_tool' }, statusCode: 'ERROR' });
      await call(2, 'omega', 't2', {}, { serviceName: 'worker' });
      const named = async (service: unknown) => (await list({ service }).expect(200)).body.conversations.map((c: any) => [c.id, c.calls, c.errors]);
      expect(await named('worker')).toEqual([['omega', 1, 0], ['alpha', 0, 1]]);
      expect(await named(['api', 'worker'])).toHaveLength(2);
      expect(await named('api')).toEqual([['alpha', 1, 0]]);
    });

    it('does not scale anything by the sample weight and reports sampled', async () => {
      await call(0, 'alpha', 't1');
      const c = (await list().expect(200)).body.conversations[0];
      expect(c.sampled).toBe(false);
      expect(c.calls).toBe(1);
    });

    it('is empty for a project without conversations', async () => {
      await span(0, { traceId: 't1' });
      expect((await list().expect(200)).body).toEqual({ conversations: [], total: 0 });
    });

    it('validates the query', async () => {
      await request(app.server).get('/api/v1/spans/conversations').query({ projectId: ctx.project.id }).set('x-api-key', key).expect(400);
      await list({ sortBy: 'id' }).expect(400);
      await list({ sortOrder: 'up' }).expect(400);
      await list({ limit: 0 }).expect(400);
      await list({ limit: 101 }).expect(400);
      await list({ offset: -1 }).expect(400);
      await list({ offset: 10_001 }).expect(400);
      await list({ q: 'x'.repeat(501) }).expect(400);
      await list({ from: new Date(now - 40 * 24 * HOUR).toISOString() }).expect(400);
      await list({ from: new Date(now + 5 * HOUR).toISOString() }).expect(400);
      await list({ limit: 100, offset: 10_000 }).expect(200);
    });

    it('answers 504 on a query timeout', async () => {
      vi.spyOn(reservoir, 'getSpanConversations').mockRejectedValueOnce(new QueryTimeoutError(30_000));
      expect((await list().expect(504)).body).toEqual({ error: TIMEOUT_MESSAGE });
    });

    it('never lists the conversations of another project', async () => {
      const other = await createTestContext();
      await createTestSpan({
        projectId: other.project.id, organizationId: other.organization.id, startTime: new Date(now),
        attributes: { [CONV]: 'foreign', 'gen_ai.operation.name': 'chat' },
      });
      await call(0, 'mine', 't1');
      expect((await list().expect(200)).body.conversations.map((c: any) => c.id)).toEqual(['mine']);
      await turns('foreign').expect(200).then((r) => expect(r.body.total).toBe(0));
    });
  });

  describe('GET /api/v1/spans/conversations/turns', () => {
    /** Two turns of 'chat-1': the first with tools (one without the id) and a final answer. */
    async function seedChat() {
      await span(0, { traceId: 'tt1', spanId: 'root1', operationName: 'POST /ask', serviceName: 'gateway', durationMs: 5000 });
      await call(0, 'chat-1', 'tt1', {
        'gen_ai.input.messages': messages(['system', 'be brief'], ['user', 'old question'], ['assistant', 'old answer'], ['user', 'what is 2 + 2?']),
        'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [{ type: 'tool_call', name: 'calc', arguments: { q: '2+2' } }] }]),
        'gen_ai.request.model': 'gpt-4o', 'gen_ai.response.model': 'gpt-4o-2024-08-06',
      }, { spanId: 'call-a', parentSpanId: 'root1' });
      await span(1, { traceId: 'tt1', operationName: 'execute_tool calc', attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'calc' }, durationMs: 40 });
      await span(1, { traceId: 'tt1', operationName: 'execute_tool search', attributes: { 'gen_ai.operation.name': 'execute_tool' }, statusCode: 'ERROR', durationMs: 90 });
      await call(2, 'chat-1', 'tt1', {
        'gen_ai.input.messages': messages(['user', 'what is 2 + 2?']),
        'gen_ai.output.messages': messages(['assistant', 'It is 4.']),
        'gen_ai.request.model': 'gpt-4o',
      }, { spanId: 'call-b', parentSpanId: 'root1' });
      await call(30, 'chat-1', 'tt2', {
        'gen_ai.input.messages': messages(['user', 'and 3 + 3?']),
        'gen_ai.output.messages': messages(['assistant', 'six']),
      }, { spanId: 'call-c' });
    }

    it('describes the turns of a conversation', async () => {
      await seedChat();
      const res = (await turns('chat-1').expect(200)).body;
      expect(res.id).toBe('chat-1');
      expect(res.total).toBe(2);
      expect(res.traceIds).toEqual(['tt1', 'tt2']);
      expect(res.summary).toEqual({
        turns: 2, calls: 3, inputTokens: 30, outputTokens: 15, errors: 0,
        firstAt: new Date(now).toISOString(), lastAt: new Date(now + 30 * MINUTE).toISOString(), sampled: false, cost: expect.any(Object),
      });
      const [first, second] = res.turns;
      expect(first).toMatchObject({
        index: 1, traceId: 'tt1', startedAt: new Date(now).toISOString(),
        service: 'gateway', operation: 'POST /ask', calls: 2, inputTokens: 20, outputTokens: 10, errors: 0,
        models: ['gpt-4o-2024-08-06', 'gpt-4o'],
        question: 'what is 2 + 2?', answer: 'It is 4.', questionTruncated: false, answerTruncated: false,
        spanId: 'call-b', sampled: false,
      });
      expect(first.durationMs).toBeGreaterThanOrEqual(5000);
      // The tool spans carry no conversation id and are listed all the same.
      expect(first.tools).toEqual([
        { name: 'calc', durationMs: 40, error: false },
        { name: 'search', durationMs: 90, error: true },
      ]);
      expect(second).toMatchObject({ index: 2, traceId: 'tt2', question: 'and 3 + 3?', answer: 'six', spanId: 'call-c', tools: [], calls: 1 });
      expect(res.turns.map((t: any) => t.projectId)).toEqual([ctx.project.id, ctx.project.id]);
    });

    it('has no answer when the last call only calls tools, and no question without messages', async () => {
      await call(0, 'agent', 't1', {
        'gen_ai.input.messages': messages(['user', 'search it']),
        'gen_ai.output.messages': messages(['assistant', 'let me look']),
      });
      await call(1, 'agent', 't1', {
        'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [{ type: 'tool_call', name: 'search', arguments: {} }] }]),
      });
      await call(5, 'bare', 't2');
      const [turn] = (await turns('agent').expect(200)).body.turns;
      expect(turn).toMatchObject({ question: 'search it', answer: null, spanId: null, answerTruncated: false });
      const [bare] = (await turns('bare').expect(200)).body.turns;
      expect(bare).toMatchObject({ question: null, answer: null, spanId: null, models: [] });
    });

    it('cuts questions and answers at 4,000 characters and says so', async () => {
      await call(0, 'big', 't1', {
        'gen_ai.input.messages': messages(['user', 'q'.repeat(4000)]),
        'gen_ai.output.messages': messages(['assistant', 'a'.repeat(4001)]),
      });
      const [turn] = (await turns('big').expect(200)).body.turns;
      expect(turn.question).toHaveLength(4000);
      expect(turn.questionTruncated).toBe(false);
      expect(turn.answer).toHaveLength(4000);
      expect(turn.answerTruncated).toBe(true);
    });

    it('keeps the tools and the time of another conversation of the same trace out of a turn', async () => {
      await span(0, { traceId: 'one', spanId: 'root0001', operationName: 'process' });
      const tool = (at: number, spanId: string, parentSpanId: string, name: string) =>
        span(at, { traceId: 'one', spanId, parentSpanId, operationName: `execute_tool ${name}`, attributes: { 'gen_ai.operation.name': 'execute_tool' } });
      await span(1, { traceId: 'one', spanId: 'wrapa001', parentSpanId: 'root0001', operationName: 'chat a' });
      await span(3, { traceId: 'one', spanId: 'wrapb001', parentSpanId: 'root0001', operationName: 'chat b' });
      await call(1, 'a', 'one', {}, { spanId: 'calla001', parentSpanId: 'wrapa001' });
      await call(3, 'b', 'one', {}, { spanId: 'callb001', parentSpanId: 'wrapb001', statusCode: 'ERROR' });
      await tool(2, 'toola001', 'wrapa001', 'lookup_a');
      await tool(4, 'toolb001', 'wrapb001', 'lookup_b');
      await tool(5, 'toolx001', 'root0001', 'lookup_nobody');

      for (const [id, name, errors] of [['a', 'lookup_a', 0], ['b', 'lookup_b', 1]] as const) {
        const res = (await turns(id).expect(200)).body;
        expect(res.turns[0].tools.map((t: any) => t.name)).toEqual([name]);
        expect(res.turns[0]).toMatchObject({ calls: 1, inputTokens: 10, outputTokens: 5, errors });
        expect(res.turns[0].durationMs).toBeLessThan(2 * MINUTE);
        expect(res.summary).toMatchObject({ calls: 1, inputTokens: 10, errors });
      }
    });

    it('keeps two conversations of one trace apart', async () => {
      await call(0, 'one', 'shared', { 'gen_ai.input.messages': messages(['user', 'for one']), 'gen_ai.output.messages': messages(['assistant', 'answer one']) });
      await call(1, 'two', 'shared', { 'gen_ai.input.messages': messages(['user', 'for two']), 'gen_ai.output.messages': messages(['assistant', 'answer two']), 'gen_ai.usage.input_tokens': 7 });
      const one = (await turns('one').expect(200)).body.turns[0];
      const two = (await turns('two').expect(200)).body.turns[0];
      expect([one.question, one.answer, one.inputTokens]).toEqual(['for one', 'answer one', 10]);
      expect([two.question, two.answer, two.inputTokens]).toEqual(['for two', 'answer two', 7]);
    });

    it('limit 0 gives the summary and the trace ids without reading any trace', async () => {
      await seedChat();
      const s = vi.spyOn(tracesService, 'getTraceSpans');
      const res = (await turns('chat-1', { limit: 0 }).expect(200)).body;
      expect(res.turns).toEqual([]);
      expect(res.traceIds).toEqual(['tt1', 'tt2']);
      expect(res.summary.turns).toBe(2);
      expect(s).not.toHaveBeenCalled();
    });

    it('pages with limit and offset, numbering turns from the first', async () => {
      for (let i = 0; i < 5; i++) await call(i, 'many', `tm${i}`);
      const s = vi.spyOn(tracesService, 'getTraceSpans');
      const res = (await turns('many', { limit: 2, offset: 2 }).expect(200)).body;
      expect(res.turns.map((t: any) => [t.index, t.traceId])).toEqual([[3, 'tm2'], [4, 'tm3']]);
      expect(res.traceIds).toHaveLength(5);
      expect(res.total).toBe(5);
      expect(s).toHaveBeenCalledTimes(2);
      for (const c of s.mock.calls) {
        expect(c[1]).toBe(ctx.project.id);
        expect(c[2]).toEqual({ limit: 500 });
      }
      expect((await turns('many', { offset: 9 }).expect(200)).body.turns).toEqual([]);
    });

    it('answers 200 with total 0 for an unknown id and for an empty range, alike', async () => {
      await call(0, 'alpha', 't1');
      const empty = {
        id: 'nothing',
        total: 0,
        summary: { turns: 0, calls: 0, inputTokens: 0, outputTokens: 0, errors: 0, firstAt: null, lastAt: null, sampled: false, cost: null },
        traceIds: [],
        turns: [],
      };
      expect((await turns('nothing').expect(200)).body).toEqual(empty);
      const outside = (await turns('alpha', { from: new Date(now - 10 * HOUR).toISOString(), to: new Date(now - 9 * HOUR).toISOString() }).expect(200)).body;
      expect(outside).toEqual({ ...empty, id: 'alpha' });
    });

    it('takes an id with quotes, percent signs and unicode as it is', async () => {
      const id = `q"uote 100%_done \\ ünï-😀`;
      await call(0, id, 't1', { 'gen_ai.input.messages': messages(['user', 'hi']) });
      const res = (await turns(id).expect(200)).body;
      expect(res.id).toBe(id);
      expect(res.total).toBe(1);
      expect(res.turns[0].question).toBe('hi');
      expect((await list({ q: '100%_' }).expect(200)).body.conversations.map((c: any) => c.id)).toEqual([id]);
    });

    it('validates the query', async () => {
      await request(app.server).get('/api/v1/spans/conversations/turns').query(win() as any).set('x-api-key', key).expect(400);
      await turns('').expect(400);
      await turns('x'.repeat(501)).expect(400);
      await turns('x'.repeat(500)).expect(200);
      await turns('c', { limit: 51 }).expect(400);
      await turns('c', { limit: -1 }).expect(400);
      await turns('c', { offset: -1 }).expect(400);
      await turns('c', { offset: 1001 }).expect(400);
      await turns('c', { from: new Date(now - 40 * 24 * HOUR).toISOString() }).expect(400);
    });

    it('answers 504 on a query timeout', async () => {
      vi.spyOn(reservoir, 'getSpanConversationTurns').mockRejectedValueOnce(new QueryTimeoutError(30_000));
      expect((await turns('c').expect(504)).body).toEqual({ error: TIMEOUT_MESSAGE });
    });
  });
  describe('several projects', () => {
    let token: string;
    let mine2: { id: string };

    const asUser = (path: string, query: Record<string, unknown>) =>
      request(app.server).get(path).query(query as any).set('Authorization', `Bearer ${token}`);
    const both = () => `${ctx.project.id},${mine2.id}`;

    beforeEach(async () => {
      token = crypto.randomBytes(32).toString('hex');
      await db.insertInto('sessions').values({ user_id: ctx.user.id, token, expires_at: new Date(Date.now() + 24 * HOUR) }).execute();
      mine2 = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    });

    it('lists one conversation per id across the projects, with the projects it spans', async () => {
      await call(0, 'shared', 'ts1', { 'gen_ai.input.messages': messages(['user', 'from project one']) });
      await call(5, 'shared', 'ts2', {}, { projectId: mine2.id });
      await call(6, 'solo', 'ts3', {}, { projectId: mine2.id });

      const res = (await asUser('/api/v1/spans/conversations', win({ projectId: both() })).expect(200)).body;
      expect(res.total).toBe(2);
      const shared = res.conversations.find((c: any) => c.id === 'shared');
      expect(shared).toMatchObject({
        turns: 2, calls: 2, inputTokens: 20, preview: 'from project one',
        projectIds: [ctx.project.id, mine2.id].sort(), firstProjectId: ctx.project.id,
      });
      expect(res.conversations.find((c: any) => c.id === 'solo')).toMatchObject({ projectIds: [mine2.id], firstProjectId: mine2.id });

      // One id answers exactly as before.
      const single = (await asUser('/api/v1/spans/conversations', win()).expect(200)).body;
      expect(single.conversations.map((c: any) => [c.id, c.turns])).toEqual([['shared', 1]]);
    });

    it('gives each turn its project and reads each trace in its own project', async () => {
      await call(0, 'shared', 'ts1');
      await call(5, 'shared', 'ts2', {}, { projectId: mine2.id });
      const s = vi.spyOn(tracesService, 'getTraceSpans');

      const res = (await asUser('/api/v1/spans/conversations/turns', win({ projectId: both(), id: 'shared' })).expect(200)).body;
      expect(res.total).toBe(2);
      expect(res.turns.map((t: any) => [t.projectId, t.traceId])).toEqual([[ctx.project.id, 'ts1'], [mine2.id, 'ts2']]);
      expect(s.mock.calls.map((c) => [c[1], c[0]])).toEqual(expect.arrayContaining([[ctx.project.id, 'ts1'], [mine2.id, 'ts2']]));
    });

    it('refuses with 403 and reads nothing when one id of two organizations is not the user\'s', async () => {
      const secondOrg = await createTestOrganization({ ownerId: ctx.user.id });
      const otherOrgProject = await createTestProject({ organizationId: secondOrg.id, userId: ctx.user.id });
      const forbidden = await createTestContext();
      await createTestSpan({
        projectId: forbidden.project.id, organizationId: forbidden.organization.id, startTime: new Date(now),
        attributes: { [CONV]: 'leak', 'gen_ai.operation.name': 'chat' },
      });
      const list = vi.spyOn(reservoir, 'getSpanConversations');
      const read = vi.spyOn(reservoir, 'getSpanConversationTurns');
      const ids = `${ctx.project.id},${otherOrgProject.id},${forbidden.project.id}`;

      const a = await asUser('/api/v1/spans/conversations', win({ projectId: ids })).expect(403);
      const b = await asUser('/api/v1/spans/conversations/turns', win({ projectId: ids, id: 'leak' })).expect(403);
      expect(JSON.stringify(a.body) + JSON.stringify(b.body)).not.toContain('leak');
      expect(list).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    });

    it('an API key stays on its own project', async () => {
      await request(app.server).get('/api/v1/spans/conversations').query(win({ projectId: both() }) as any).set('x-api-key', key).expect(403);
    });
  });
});
