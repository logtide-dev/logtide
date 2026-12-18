import { describe, it, expect } from 'vitest';
import { spanConversation } from './conversation.js';

const read = (attributes: Record<string, unknown>, events: unknown[] = []) =>
  spanConversation({ attributes, events } as never);

describe('spanConversation', () => {
  it('is null for a span without messages', () => {
    expect(read({})).toBeNull();
    expect(spanConversation({ attributes: null, events: null } as never)).toBeNull();
    expect(read({ 'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': 3 })).toBeNull();
  });

  it('reads the OpenTelemetry messages, tool calls and system instructions', () => {
    const c = read({
      'gen_ai.system_instructions': JSON.stringify([{ type: 'text', content: 'Be short.' }]),
      'gen_ai.input.messages': JSON.stringify([
        { role: 'user', parts: [{ type: 'text', content: 'Where is it?' }, { type: 'uri', modality: 'image', mime_type: 'image/png' }] },
        { role: 'assistant', parts: [{ type: 'tool_call', id: '1', name: 'get_order', arguments: { id: 7 } }] },
        { role: 'tool', parts: [{ type: 'tool_call_response', id: '1', response: { status: 'shipped' } }] },
      ]),
      'gen_ai.output.messages': JSON.stringify([
        { role: 'assistant', parts: [{ type: 'text', content: 'On its way.' }], finish_reason: 'stop' },
      ]),
    })!;
    expect(c.input.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(c.input[1].parts[1]).toEqual({ type: 'other', label: 'image, image/png' });
    expect(c.input[2].parts[0]).toEqual({ type: 'tool_call', name: 'get_order', body: '{\n  "id": 7\n}' });
    expect(c.input[3].parts[0]).toMatchObject({ type: 'tool_result', body: '{\n  "status": "shipped"\n}' });
    expect(c.output).toEqual([{ role: 'assistant', parts: [{ type: 'text', text: 'On its way.' }], finishReason: 'stop' }]);
  });

  it('takes values that arrive already parsed, and the details event', () => {
    const messages = [{ role: 'user', parts: [{ type: 'text', content: 'hi' }] }];
    expect(read({ 'gen_ai.input.messages': messages })!.input).toHaveLength(1);
    const event = {
      name: 'gen_ai.client.inference.operation.details',
      attributes: { 'gen_ai.input.messages': messages },
    };
    expect(read({}, [event])!.input).toHaveLength(1);
  });

  it('reads numbered attributes in order, past ten messages', () => {
    const attrs: Record<string, unknown> = {};
    for (let i = 11; i >= 0; i--) {
      attrs[`gen_ai.prompt.${i}.role`] = i % 2 ? 'assistant' : 'user';
      attrs[`gen_ai.prompt.${i}.content`] = `m${i}`;
    }
    attrs['gen_ai.completion.0.role'] = 'assistant';
    attrs['gen_ai.completion.0.tool_calls.0.name'] = 'search';
    attrs['gen_ai.completion.0.tool_calls.0.arguments'] = '{"q":"a"}';
    const c = read(attrs)!;
    expect(c.input.map((m) => (m.parts[0] as { text: string }).text)).toEqual(
      Array.from({ length: 12 }, (_, i) => `m${i}`),
    );
    expect(c.output[0].parts).toEqual([{ type: 'tool_call', name: 'search', body: '{\n  "q": "a"\n}' }]);
  });

  it('reads the OpenInference attributes', () => {
    const c = read({
      'llm.input_messages.0.message.role': 'user',
      'llm.input_messages.0.message.content': 'hi',
      'llm.output_messages.0.message.role': 'assistant',
      'llm.output_messages.0.message.tool_calls.0.tool_call.function.name': 'search',
      'llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments': '{}',
    })!;
    expect(c.input[0].parts).toEqual([{ type: 'text', text: 'hi' }]);
    expect(c.output[0].parts).toEqual([{ type: 'tool_call', name: 'search', body: '{}' }]);
  });

  it('reads the Vercel AI SDK attributes', () => {
    const c = read({
      'ai.prompt.messages': JSON.stringify([
        { role: 'system', content: 'Be kind' },
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'tool', content: [{ type: 'tool-result', toolName: 'search', output: { n: 1 } }] },
      ]),
      'ai.response.text': 'hello',
      'ai.response.toolCalls': JSON.stringify([{ toolName: 'search', input: { q: 'a' } }]),
    })!;
    expect(c.input.map((m) => m.role)).toEqual(['system', 'user', 'tool']);
    expect(c.input[2].parts[0]).toMatchObject({ type: 'tool_result', name: 'search' });
    expect(c.output[0].parts).toEqual([
      { type: 'text', text: 'hello' },
      { type: 'tool_call', name: 'search', body: '{\n  "q": "a"\n}' },
    ]);
  });

  it('reads the older message events', () => {
    const c = read({}, [
      { name: 'gen_ai.user.message', attributes: { content: 'hi' } },
      {
        name: 'gen_ai.choice',
        attributes: { index: 0, finish_reason: 'stop', message: '{"role":"assistant","content":"hello"}' },
      },
    ])!;
    expect(c.input).toEqual([{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }]);
    expect(c.output).toEqual([{ role: 'assistant', parts: [{ type: 'text', text: 'hello' }], finishReason: 'stop' }]);
  });

  it('shows the arguments and the result of a tool span', () => {
    const c = read({
      'gen_ai.tool.name': 'get_order',
      'gen_ai.tool.call.arguments': '{"id":7}',
      'gen_ai.tool.call.result': 'done',
    })!;
    expect(c.input[0].parts[0]).toMatchObject({ type: 'tool_call', name: 'get_order' });
    expect(c.output[0].parts[0]).toEqual({ type: 'tool_result', name: 'get_order', body: 'done' });
  });

  it('names an attribute cut in the middle instead of hiding it, and survives odd shapes', () => {
    expect(read({ 'gen_ai.input.messages': '[{"role":"user","parts":[{"ty' })!.unreadable).toEqual([
      'gen_ai.input.messages',
    ]);
    expect(read({ 'gen_ai.input.messages': '[null, 3, {"role":"user"}, {"parts":[null]}]' })).toBeNull();
    expect(read({ 'gen_ai.prompt.0.__proto__.x': 'y', 'gen_ai.prompt.0.content': 'ok' })!.input).toHaveLength(1);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});
