/** What goto() rejects with when a guard or a newer navigation stops it: expected, not a failure. */
export function isStoppedNavigation(reason: unknown): boolean {
  return reason instanceof Error && /^navigation (cancelled|aborted)$/.test(reason.message);
}
