/**
 * The duration of a stored span in milliseconds, with the fraction when the
 * span was stored with microseconds. `us` absent or not a finite number (a
 * row stored before the column existed) falls back to the whole `ms`. A `us`
 * that disagrees with `ms` by a millisecond or more is not trusted either.
 */
export function readSpanDurationMs(ms: unknown, us: unknown): number {
  const whole = Number(ms);
  if (us === null || us === undefined || us === '') return whole;
  const micros = Number(us);
  if (!Number.isFinite(micros) || micros < 0) return whole;
  const exact = micros / 1000;
  return Math.abs(exact - whole) < 1 ? exact : whole;
}

/** Whole microseconds to store for a span, or undefined when it has none. */
export function spanDurationUs(span: { durationUs?: number }): number | undefined {
  const us = span.durationUs;
  return us !== undefined && Number.isFinite(us) && us >= 0 ? Math.round(us) : undefined;
}
