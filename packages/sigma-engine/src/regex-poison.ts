/**
 * Regular expressions that ran over their time, shared by the Node guard and
 * the browser one.
 */

/** How long a pattern that ran over its budget is skipped. */
export const POISON_TTL_MS = 5 * 60_000;
export const REGEX_TIME_BUDGET_MS = 100;
const MAX_POISONED = 1_000;

/**
 * Patterns that ran over the budget, per scope (the organization): the length
 * of the value that did it, and until when. A value at most half as long is
 * still tried.
 */
const poisoned = new Map<string, { length: number; until: number }>();
let currentScope = '';

/** Run a synchronous piece of work on behalf of one organization. */
export function withRegexScope<T>(scope: string | undefined, work: () => T): T {
  const previous = currentScope;
  currentScope = scope ?? previous;
  try {
    return work();
  } finally {
    currentScope = previous;
  }
}

export function poisonKey(pattern: string, flags: string, scope: string = currentScope): string {
  return `${scope}\u0000${flags}/${pattern}`;
}

export function isBlocked(key: string, value?: string): boolean {
  const entry = poisoned.get(key);
  if (!entry) return false;
  if (Date.now() >= entry.until) {
    poisoned.delete(key);
    return false;
  }
  return value === undefined || value.length * 2 > entry.length;
}

export function poison(key: string, value: string): void {
  if (poisoned.size >= MAX_POISONED) poisoned.delete(poisoned.keys().next().value!);
  poisoned.set(key, { length: value.length, until: Date.now() + POISON_TTL_MS });
}

/** True when the pattern is skipped for now (for this value, when given). */
export function isRegexPoisoned(pattern: string, flags: string, scope?: string, value?: string): boolean {
  return isBlocked(poisonKey(pattern, flags, scope), value);
}

export function clearPoisoned(): void {
  poisoned.clear();
}
