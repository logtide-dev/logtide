import type { ExtractedFields } from './types.js';

/** Deeper values are dropped: walking or serializing them would overflow the stack. */
const MAX_DEPTH = 32;

const UNSAFE = /[\0\ud800-\udfff]/;

/**
 * A copy of what a step extracted that every engine can store: no NUL or lone
 * surrogate (Postgres jsonb rejects them), nothing nested too deep, no
 * `__proto__` (assigning it replaces the prototype) and no undefined value (it
 * would erase a received one).
 */
export function storableFields(extracted: Record<string, unknown>): ExtractedFields {
  return storableObject(extracted, 0);
}

function storableObject(fields: object, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(fields)) {
    const key = storableText(name);
    if (key === '__proto__') continue;
    const item = storable(value, depth);
    if (item !== undefined) out[key] = item;
  }
  return out;
}

function storable(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return storableText(value);
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_DEPTH) return undefined;
  // null and not a hole: the other items keep their place.
  if (Array.isArray(value)) return value.map((item) => storable(item, depth + 1) ?? null);
  return storableObject(value, depth + 1);
}

/** `text` without NUL and lone surrogates. */
export function storableText(text: string): string {
  if (!UNSAFE.test(text)) return text;
  return text.replaceAll('\0', '').replace(/\p{Surrogate}/gu, '\ufffd');
}
