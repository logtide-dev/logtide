// What every engine can store. PostgreSQL takes no NUL and no lone surrogate
// (half of an emoji, as a text cut in the middle leaves) in jsonb, ClickHouse no
// lone surrogate, MongoDB no NUL in a key and no document nested 180 levels.

/** Levels of objects and lists a stored value may have, itself included. */
export const MAX_JSON_DEPTH = 100;

/** ES2024, and in Node since 20. */
type Text = string & { isWellFormed(): boolean; toWellFormed(): string };

const isStorableText = (text: string): boolean => !text.includes('\0') && (text as Text).isWellFormed();

/** Without NUL, and with U+FFFD in the place of each lone surrogate. */
export function storableText(text: string): string {
  return isStorableText(text) ? text : (text.replaceAll('\0', '') as Text).toWellFormed();
}

/** False for a text no database reads as a UUID. Another way to write one only adds braces and hyphens. */
export function mayBeUuid(id: string | null | undefined): boolean {
  return /^[0-9a-f]{32}$/i.test(String(id).replace(/[{}-]/g, ''));
}

/**
 * `clean`: it can be stored as it is. `unsafe`: after cleanJson. `too_deep`:
 * never, it has more than MAX_JSON_DEPTH levels (or contains itself).
 * Stops at that depth, so that no value can overflow the stack.
 */
export type JsonState = 'clean' | 'unsafe' | 'too_deep';

export function inspectJson(value: unknown): JsonState {
  const states: JsonState[] = ['clean', 'unsafe', 'too_deep'];
  return states[inspect(value, 0)];
}

function inspect(value: unknown, depth: number): 0 | 1 | 2 {
  if (typeof value === 'string') return isStorableText(value) ? 0 : 1;
  if (typeof value === 'bigint') return 1;
  if (typeof value !== 'object' || value === null || hasOwnJson(value)) return 0;
  if (depth >= MAX_JSON_DEPTH) return 2;
  let worst: 0 | 1 = 0;
  if (Array.isArray(value)) {
    for (const item of value) {
      const state = inspect(item, depth + 1);
      if (state === 2) return 2;
      if (state === 1) worst = 1;
    }
    return worst;
  }
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || !isStorableText(key)) worst = 1;
    const state = inspect((value as Record<string, unknown>)[key], depth + 1);
    if (state === 2) return 2;
    if (state === 1) worst = 1;
  }
  return worst;
}

/**
 * A copy that can be stored: storableText on texts and keys, a bigint as text,
 * no `__proto__` (assigning it replaces the prototype). When two keys become
 * the same one, the one that was sent like that is kept. Only for a value that
 * is not `too_deep`.
 */
export function cleanJson<T>(value: T): T {
  return clean(value) as T;
}

function clean(value: unknown): unknown {
  if (typeof value === 'string') return storableText(value);
  if (typeof value === 'bigint') return String(value);
  if (typeof value !== 'object' || value === null || hasOwnJson(value)) return value;
  if (Array.isArray(value)) return value.map(clean);
  const out: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value)) {
    const key = storableText(name);
    if (key === '__proto__' || (key !== name && Object.hasOwn(value, key))) continue;
    out[key] = clean(item);
  }
  return out;
}

/** A Date and the like say themselves what they are in JSON. */
function hasOwnJson(value: object): boolean {
  return typeof (value as { toJSON?: unknown }).toJSON === 'function';
}
