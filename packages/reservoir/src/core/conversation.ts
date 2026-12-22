// The conversation rules of a span, in one place for the reference engine and
// for tests. The engines express the same rules in their own query language;
// the conformance suite holds them together.

import {
  SPAN_CACHE_TOKEN_KEYS,
  SPAN_CONVERSATION_ATTRIBUTE,
  SPAN_CONVERSATION_CALL_OPERATIONS,
  SPAN_CONVERSATION_MAX_TOKEN_VALUE,
  SPAN_CONVERSATION_TOKEN_KEYS,
  SPAN_MODEL_KEYS,
  SPAN_PROVIDER_KEYS,
  SPAN_TOKEN_USAGE_OPERATIONS,
  SPAN_UNPRICED_TOKEN_KEYS,
} from './constants.js';

type Attributes = Record<string, unknown> | null | undefined;

/** The conversation of a span: a non-empty string `gen_ai.conversation.id` attribute, nothing else. */
export function conversationIdOf(attributes: Attributes): string | null {
  const id = attributes?.[SPAN_CONVERSATION_ATTRIBUTE];
  return typeof id === 'string' && id !== '' ? id : null;
}

/** Whether the span is a model call (`gen_ai.operation.name` is a string of SPAN_CONVERSATION_CALL_OPERATIONS). */
export function isModelCall(attributes: Attributes): boolean {
  const op = attributes?.['gen_ai.operation.name'];
  return typeof op === 'string' && SPAN_CONVERSATION_CALL_OPERATIONS.includes(op);
}

/**
 * A token value: a finite number from 0 to SPAN_CONVERSATION_MAX_TOKEN_VALUE,
 * or a string of 1 to 16 digits within it; null for anything else.
 */
export function tokenValue(value: unknown): number | null {
  let n: number;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^[0-9]{1,16}$/.test(value)) n = Number(value);
  else return null;
  return Number.isFinite(n) && n >= 0 && n <= SPAN_CONVERSATION_MAX_TOKEN_VALUE ? n : null;
}

/** The tokens of a model call on one side: the first spelling with a usable value, else 0. */
export function callTokens(attributes: Attributes, side: 'input' | 'output'): number {
  for (const key of SPAN_CONVERSATION_TOKEN_KEYS[side]) {
    const n = tokenValue(attributes?.[key]);
    if (n !== null) return n;
  }
  return 0;
}

/** Whether the tokens of the span are billed: a model call or an embedding. */
export function isBilledCall(attributes: Attributes): boolean {
  const op = attributes?.['gen_ai.operation.name'];
  return typeof op === 'string' && SPAN_TOKEN_USAGE_OPERATIONS.includes(op);
}

const firstName = (attributes: Attributes, keys: readonly string[]): string | null => {
  for (const key of keys) {
    const value = attributes?.[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return null;
};

const firstToken = (attributes: Attributes, keys: readonly string[]): number | null => {
  for (const key of keys) {
    const n = tokenValue(attributes?.[key]);
    if (n !== null) return n;
  }
  return null;
};

export const modelOf = (attributes: Attributes): string | null => firstName(attributes, SPAN_MODEL_KEYS);
export const providerOf = (attributes: Attributes): string | null => firstName(attributes, SPAN_PROVIDER_KEYS);

/** What one billed call contributes to getSpanTokenUsage, and the whole input that decides its context band. */
export function billedTokens(attributes: Attributes): {
  contextInput: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  hasUnpricedTokens: boolean;
  missingUsage: boolean;
  cacheOutsideInput: boolean;
} {
  const input = firstToken(attributes, SPAN_CONVERSATION_TOKEN_KEYS.input);
  const output = firstToken(attributes, SPAN_CONVERSATION_TOKEN_KEYS.output);
  const cacheReadTokens = firstToken(attributes, SPAN_CACHE_TOKEN_KEYS.read) ?? 0;
  const cacheWriteTokens = firstToken(attributes, SPAN_CACHE_TOKEN_KEYS.write) ?? 0;
  // More cached than sent: the input cannot include them.
  const cacheOutsideInput = input !== null && cacheReadTokens + cacheWriteTokens > input;
  return {
    contextInput: cacheOutsideInput ? input + cacheReadTokens + cacheWriteTokens : (input ?? 0),
    inputTokens: cacheOutsideInput ? input : Math.max(0, (input ?? 0) - cacheReadTokens - cacheWriteTokens),
    cacheOutsideInput,
    outputTokens: output ?? 0,
    cacheReadTokens,
    cacheWriteTokens,
    hasUnpricedTokens: SPAN_UNPRICED_TOKEN_KEYS.some((key) => (tokenValue(attributes?.[key]) ?? 0) > 0),
    missingUsage: input === null || (output === null && attributes?.['gen_ai.operation.name'] !== 'embeddings'),
  };
}
