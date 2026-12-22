import { availableParallelism } from 'node:os';

/**
 * Steps of one pipeline. Real ones have a few. A pipeline saved with more
 * before the limit is read and shown whole, and runs its first MAX_STEPS.
 */
export const MAX_STEPS = 50;
export const MAX_PATTERN_LENGTH = 4096;
/** Field names a step reads or writes. */
export const MAX_FIELD_LENGTH = 256;
export const MAX_DESCRIPTION_LENGTH = 4096;
/** Fifty steps with the longest patterns fit. */
export const MAX_YAML_LENGTH = 256 * 1024;

/** One value against one grok pattern. Past it the pattern is suspended. */
export const VALUE_BUDGET_MS = 100;

/** Execution of all the steps over one batch, waiting for a thread excluded. */
export const BATCH_BUDGET_MS = 1_000;

/** Time a batch may spend waiting for a free grok thread. */
export const QUEUE_WAIT_MS = 5_000;

/** How long a pattern, or the grok steps of a pipeline, stay suspended. */
export const SUSPEND_MS = 10 * 60 * 1_000;

/** Batches of one pipeline that run out of time in a row before its grok steps are suspended. */
export const MAX_CONSECUTIVE_TIMEOUTS = 3;

/** Steps on the main thread give the event loop back after this many logs... */
export const YIELD_EVERY_LOGS = 100;

/** ...or after this long, whichever comes first (large messages). */
export const YIELD_EVERY_MS = 10;

/**
 * Grok threads per process. Always even, so that two organizations capped at
 * half of the threads each never leave one idle.
 */
export function poolSize(): number {
  return availableParallelism() > 4 ? 4 : 2;
}
