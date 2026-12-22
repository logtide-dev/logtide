// What only the storage server knows about a stored query's regexes. Search
// finds out when it runs; a saved search or an alert rule must find out before
// it is stored, or it never works.

import { logQueryRegexes, parseLogQuery } from '@logtide/shared';
import { reservoir } from '../../database/reservoir.js';

/**
 * The refusal of the server for the regexes of `q`; null when it will run them,
 * when there are none, or when it cannot be asked (the save goes through).
 * `q` must already have passed the grammar and the engine checks.
 */
export async function storedRegexProblem(
  q: string | null | undefined,
): Promise<{ message: string; position: number } | null> {
  if (!q) return null;
  const parsed = parseLogQuery(q);
  if (!parsed.ok) return null;
  const regexes = logQueryRegexes(parsed.query).map((condition) => condition.regex);
  if (regexes.length === 0) return null;
  const message = await reservoir.regexProblem(regexes).catch((err: unknown) => {
    console.warn('[Query] the storage server could not be asked about a regex:', err);
    return null;
  });
  return message === null ? null : { message, position: Math.max(0, q.search(/~i?\(/)) };
}
