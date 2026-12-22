import { describe, it, expect } from 'vitest';
import { spansOfConversation } from '../../../modules/traces/conversation-turn-spans.js';

const CONV = 'gen_ai.conversation.id';
const span = (span_id: string, parent_span_id: string | null, attributes: Record<string, unknown> = {}) => ({
  span_id,
  parent_span_id,
  attributes,
  events: null,
});
const chat = (id: string, parent: string | null, conversation: string, extra: Record<string, unknown> = {}) =>
  span(id, parent, { [CONV]: conversation, 'gen_ai.operation.name': 'chat', ...extra });
const tool = (id: string, parent: string | null, extra: Record<string, unknown> = {}) =>
  span(id, parent, { 'gen_ai.operation.name': 'execute_tool', ...extra });
const ids = (conversation: string, spans: ReturnType<typeof span>[]) => spansOfConversation(conversation, spans).spans.map((s) => s.span_id);

describe('the spans of one conversation in a trace', () => {
  it('are all of them while the trace holds one conversation', () => {
    const spans = [span('root', null), chat('c', 'root', 'a'), tool('t', 'root'), tool('orphan', 'gone')];
    expect(spansOfConversation('a', spans)).toEqual({ spans, shared: false });
  });

  it('follow the id of the span, then of the nearest span above it', () => {
    const spans = [
      span('root', null),
      span('agent-a', 'root', { [CONV]: 'a' }),
      span('agent-b', 'root', { [CONV]: 'b' }),
      tool('ta', 'agent-a'),
      tool('tb', 'agent-b'),
      tool('own', 'agent-b', { [CONV]: 'a' }),
    ];
    expect(ids('a', spans)).toEqual(['agent-a', 'ta', 'own']);
    expect(ids('b', spans)).toEqual(['agent-b', 'tb']);
    expect(spansOfConversation('a', spans).shared).toBe(true);
  });

  it('go by the calls under the same parent when no span above has an id', () => {
    const spans = [
      span('root', null),
      span('wrap-a', 'root'),
      span('wrap-b', 'root'),
      chat('ca', 'wrap-a', 'a'),
      chat('cb', 'wrap-b', 'b'),
      span('step', 'wrap-a'),
      tool('ta', 'step'),
      tool('tb', 'wrap-b'),
    ];
    expect(ids('a', spans)).toEqual(['wrap-a', 'ca', 'step', 'ta']);
    expect(ids('b', spans)).toEqual(['wrap-b', 'cb', 'tb']);
  });

  it('take a tool whose call id is in the messages of the calls of one conversation', () => {
    const asked = (call: string) => ({
      'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [{ type: 'tool_call', id: call, name: 'x' }] }]),
    });
    const spans = [
      span('root', null),
      chat('ca', 'root', 'a', asked('call_aaa111')),
      chat('cb', 'root', 'b', asked('call_bbb222')),
      tool('ta', 'root', { 'gen_ai.tool.call.id': 'call_aaa111' }),
      tool('tb', 'root', { 'gen_ai.tool.call.id': 'call_bbb222' }),
    ];
    expect(ids('a', spans)).toEqual(['ca', 'ta']);
    expect(ids('b', spans)).toEqual(['cb', 'tb']);
  });

  it('leave out what could be of either', () => {
    const spans = [span('root', null), chat('ca', 'root', 'a'), chat('cb', 'root', 'b'), tool('flat', 'root'), tool('orphan', 'gone')];
    expect(ids('a', spans)).toEqual(['ca']);
    expect(ids('b', spans)).toEqual(['cb']);
  });

  it('do not loop on spans that are each other parents', () => {
    const spans = [span('x', 'y'), span('y', 'x'), tool('t', 'x'), chat('ca', null, 'a'), chat('cb', null, 'b')];
    expect(ids('a', spans)).toEqual(['ca']);
  });
});
