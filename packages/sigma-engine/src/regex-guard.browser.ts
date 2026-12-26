/**
 * The regex guard for browsers, which takes the place of regex-guard.ts there
 * (see "browser" in package.json).
 *
 * A page cannot stop a regular expression from the thread that runs it, so
 * here it runs in place. One that took longer than the budget is treated as in
 * Node: its answer is dropped and the pattern is skipped for a while. One that
 * never ends can only be stopped from outside: run the engine in a Web Worker
 * and terminate it when it takes too long.
 */
import { REGEX_TIME_BUDGET_MS, clearPoisoned, isBlocked, poison, poisonKey } from './regex-poison.js';

export { POISON_TTL_MS, REGEX_TIME_BUDGET_MS, isRegexPoisoned, withRegexScope } from './regex-poison.js';

const MAX_COMPILED = 1_000;
const compiled = new Map<string, RegExp | null>();

function compile(pattern: string, flags: string): RegExp | null {
  const key = `${flags}/${pattern}`;
  let regex = compiled.get(key);
  if (regex === undefined) {
    try {
      regex = new RegExp(pattern, flags);
    } catch {
      regex = null;
    }
    if (compiled.size >= MAX_COMPILED) compiled.clear();
    compiled.set(key, regex);
  }
  return regex;
}

function run(regex: RegExp, key: string, value: string, budgetMs: number): RegExpExecArray | null {
  const start = performance.now();
  regex.lastIndex = 0;
  const found = regex.exec(value);
  if (performance.now() - start <= budgetMs) return found;
  poison(key, value);
  return null;
}

export function boundedRegexTest(
  pattern: string,
  flags: string,
  value: string,
  budgetMs: number = REGEX_TIME_BUDGET_MS,
  scope?: string
): boolean {
  const key = poisonKey(pattern, flags, scope);
  const regex = isBlocked(key, value) ? null : compile(pattern, flags);
  return regex !== null && run(regex, key, value, budgetMs) !== null;
}

export function boundedRegexGroups(
  pattern: string,
  flags: string,
  value: string,
  budgetMs: number = REGEX_TIME_BUDGET_MS
): Record<string, string | undefined> | null {
  const key = poisonKey(pattern, flags);
  const regex = isBlocked(key, value) ? null : compile(pattern, flags);
  const found = regex && run(regex, key, value, budgetMs);
  return found ? { ...found.groups } : null;
}

export function boundedRegexCompiles(pattern: string, flags: string): boolean {
  return compile(pattern, flags) !== null;
}

export function resetRegexGuard(): void {
  compiled.clear();
  clearPoisoned();
}
