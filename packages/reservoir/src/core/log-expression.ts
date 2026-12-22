// What engines share about a compiled boolean expression.

import type { LogRegex } from '@logtide/shared';
import { ANALYTICS_TIMEOUT_MS } from './constants.js';
import { asQueryTimeout, RegexNotSupportedError } from './errors.js';
import { engineRegexProblem } from './regex-dialect.js';
import type { CompiledNode, EngineType } from './types.js';

/** Every regex of an expression, in tree order. */
export function expressionRegexes(node: CompiledNode | undefined): LogRegex[] {
  if (!node) return [];
  switch (node.kind) {
    case 'and':
    case 'or':
      return node.nodes.flatMap(expressionRegexes);
    case 'not':
      return expressionRegexes(node.node);
    case 'regex':
      return [node.regex];
    default:
      return [];
  }
}

/** Longest a search waits for its total when the rows are what was asked for. */
export const ESTIMATE_COUNT_TIMEOUT_MS = 2_000;

/**
 * The time limit of a log read, 0 for none. A deployment may lift the limit on
 * its own reads (ANALYTICS_TIMEOUT_MS=0), never the one on a user's regex.
 */
export function readLimitMs(configured: number | undefined, expression: CompiledNode | undefined): number {
  const ms = configured ?? ANALYTICS_TIMEOUT_MS;
  if (ms > 0) return ms;
  return expressionRegexes(expression).length > 0 ? ANALYTICS_TIMEOUT_MS : 0;
}

/**
 * Runs a log read that carries user regexes: refuses the forms the engine
 * cannot bound, and turns its errors into ones the caller can show. A read
 * without regexes runs as it is.
 */
export async function guardRegexRead<T>(
  engine: EngineType,
  expression: CompiledNode | undefined,
  timeoutMs: number,
  run: (hasRegex: boolean) => Promise<T>,
): Promise<T> {
  const regexes = expressionRegexes(expression);
  if (regexes.length === 0) return run(false);
  const problem = engineRegexProblem(engine, regexes);
  if (problem !== null) throw new RegexNotSupportedError(problem);
  try {
    return await run(true);
  } catch (err) {
    const timeout = asQueryTimeout(err, timeoutMs, engine);
    if (timeout) throw timeout;
    if (isRegexCompileError(err)) {
      throw new RegexNotSupportedError('The database could not compile this regex, simplify it', err);
    }
    throw err;
  }
}

/** Postgres 2201B invalid_regular_expression, ClickHouse 427 CANNOT_COMPILE_REGEXP, MongoDB 51091. */
function isRegexCompileError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === '2201B' || code === '427' || code === 51091;
}
