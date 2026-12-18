import { describe, expect, it } from 'vitest';
import { callTokens, conversationIdOf, isModelCall, tokenValue } from './conversation.js';

describe('conversationIdOf', () => {
  it('takes a non-empty string under the literal key only', () => {
    expect(conversationIdOf({ 'gen_ai.conversation.id': 'c1' })).toBe('c1');
    for (const id of ['', 1, true, null, ['c'], { a: 1 }, undefined]) {
      expect(conversationIdOf({ 'gen_ai.conversation.id': id })).toBeNull();
    }
    expect(conversationIdOf({ gen_ai: { conversation: { id: 'c1' } } })).toBeNull();
    expect(conversationIdOf(undefined)).toBeNull();
  });
});

describe('isModelCall', () => {
  it('knows the three operations, case-sensitive and string only', () => {
    for (const op of ['chat', 'text_completion', 'generate_content']) expect(isModelCall({ 'gen_ai.operation.name': op })).toBe(true);
    for (const op of ['invoke_agent', 'execute_tool', 'embeddings', 'Chat', 'chat ', 1, ['chat']]) {
      expect(isModelCall({ 'gen_ai.operation.name': op })).toBe(false);
    }
    expect(isModelCall(null)).toBe(false);
  });
});

describe('tokenValue', () => {
  it('counts finite non-negative numbers and strings of digits', () => {
    expect(tokenValue(0)).toBe(0);
    expect(tokenValue(12)).toBe(12);
    expect(tokenValue(2.5)).toBe(2.5);
    expect(tokenValue('007')).toBe(7);
    expect(tokenValue('999999999999999')).toBe(999_999_999_999_999);
  });

  it('refuses everything else', () => {
    for (const v of [-1, NaN, Infinity, 1e16, '1.5', '-1', ' 1', '1 ', '', 'abc', '12345678901234567', '9999999999999999', true, null, [1], {}, undefined]) {
      expect(tokenValue(v), String(v)).toBeNull();
    }
  });
});

describe('callTokens', () => {
  it('reads the current spelling, then the older one, per side', () => {
    expect(callTokens({ 'gen_ai.usage.input_tokens': 3, 'gen_ai.usage.prompt_tokens': 9 }, 'input')).toBe(3);
    expect(callTokens({ 'gen_ai.usage.prompt_tokens': 9 }, 'input')).toBe(9);
    expect(callTokens({ 'gen_ai.usage.input_tokens': 'x', 'gen_ai.usage.prompt_tokens': '4' }, 'input')).toBe(4);
    expect(callTokens({ 'gen_ai.usage.input_tokens': 3, 'gen_ai.usage.completion_tokens': 5 }, 'output')).toBe(5);
    expect(callTokens({}, 'output')).toBe(0);
  });
});
