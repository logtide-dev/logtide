import { QueryTimeoutError } from '@logtide/reservoir';

/**
 * Longest wait for the reads of one rule evaluation. The engines stop a query at
 * their own limit (30 s by default) well before; this one also covers a limit that
 * was raised or turned off, and rules that need many reads.
 */
export const RULE_READ_LIMIT_MS = 60_000;

/** Connections of the database pool one rule evaluation may hold at once, reads and writes alike. */
export const RULE_CONNECTIONS = 2;

/** The worker is shutting down: the evaluation was given up before it changed anything. */
export class StoppedError extends Error {
  constructor() {
    super('the worker is stopping');
    this.name = 'StoppedError';
  }
}

let stop = new AbortController();
/** Evaluations that may have changed a rule and have not handed their notifications over yet. */
const unfinished = new Set<Promise<unknown>>();

export const evaluationsStopped = (): boolean => stop.signal.aborted;

/** Counts `evaluation`, from its start to the hand over of its notifications, for stopEvaluations. */
export function untilHandedOver<T>(evaluation: () => Promise<T>): Promise<T> {
  const running = evaluation();
  const settled: Promise<unknown> = running.then(
    () => unfinished.delete(settled),
    () => unfinished.delete(settled)
  );
  unfinished.add(settled);
  return running;
}

/**
 * Before the queue is closed: gives up the evaluations that are still reading, starts no
 * other one, and waits for those that already changed their rule until their notifications
 * are on the queue. Otherwise a rule would be marked as notified with nothing sent.
 */
export async function stopEvaluations(limitMs = 8_000): Promise<void> {
  stop.abort(new StoppedError());
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, limitMs);
  });
  await Promise.race([Promise.all(unfinished), limit]);
  clearTimeout(timer);
}

/** Tests only. */
export function allowEvaluations(): void {
  stop = new AbortController();
}

/**
 * `read`, given up with a QueryTimeoutError after `limitMs`. Only the reads belong in
 * here: what comes back late is dropped, so it can never change the state of a rule.
 * `read` checks the signal before each of its queries: it fires as soon as the evaluation is over.
 */
export async function withinReadLimit<T>(
  read: (signal: AbortSignal) => Promise<T>,
  limitMs: number = RULE_READ_LIMIT_MS
): Promise<T> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const { signal } = stop;
  let onStop: (() => void) | undefined;
  const expired = new Promise<never>((_, reject) => {
    onStop = () => {
      abort.abort(signal.reason);
      reject(signal.reason);
    };
    if (signal.aborted) onStop();
    else signal.addEventListener('abort', onStop, { once: true });
    timer = setTimeout(() => {
      const error = new QueryTimeoutError(limitMs);
      abort.abort(error);
      reject(error);
    }, limitMs);
  });
  try {
    return await Promise.race([expired, read(abort.signal)]);
  } finally {
    clearTimeout(timer);
    if (onStop) signal.removeEventListener('abort', onStop);
    // Also when one read failed: the others of this evaluation are of no use any more.
    abort.abort();
  }
}
