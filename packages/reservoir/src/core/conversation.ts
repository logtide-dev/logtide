// The conversation rules of a span, in one place for the reference engine and
// for tests. The engines express the same rules in their own query language;
// the conformance suite holds them together.

import {
  SPAN_CONVERSATION_ATTRIBUTE,
  SPAN_CONVERSATION_CALL_OPERATIONS,
  SPAN_CONVERSATION_MAX_TOKEN_VALUE,
  SPAN_CONVERSATION_TOKEN_KEYS,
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
