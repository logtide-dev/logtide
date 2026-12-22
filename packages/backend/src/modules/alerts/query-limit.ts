import { QueryTimeoutError } from '@logtide/reservoir';

/**
 * Longest wait for the reads of one rule evaluation. The engines stop a query at
 * their own limit (30 s by default) well before; this one also covers a limit that
 * was raised or turned off, and rules that need many reads.
 */
export const RULE_READ_LIMIT_MS = 60_000;

/**
 * `read`, given up with a QueryTimeoutError after `limitMs`. Only the reads belong in
 * here: what comes back late is dropped, so it can never change the state of a rule.
 * `read` checks the signal between its queries.
 */
export async function withinReadLimit<T>(
  read: (signal: AbortSignal) => Promise<T>,
  limitMs: number = RULE_READ_LIMIT_MS
): Promise<T> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new QueryTimeoutError(limitMs);
      abort.abort(error);
      reject(error);
    }, limitMs);
  });
  try {
    return await Promise.race([read(abort.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}
