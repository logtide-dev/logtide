/**
 * Whether a result of the storage layer counts a span that stands for more
 * than itself (sample weight above 1), which makes its numbers estimates.
 * Most readers leave the key out when nothing is sampled.
 */
export function isEstimated(row: { estimated?: boolean }): boolean {
  return row.estimated === true;
}

/** `{ estimated: true }`, or nothing: for answers that carry the key only when it is true. */
export function estimatedFlag(estimated: boolean): { estimated?: true } {
  return estimated ? { estimated: true } : {};
}
