export const MIN_RATE = 0.1;
export const MAX_RATE = 100;
const RATE_SHAPE = /^\d+(?:\.\d{1,3})?$/;

/**
 * Spans a day the project would store at `ratePercent`, from what was RECEIVED in 7 days (stored plus sampled
 * out), so the number is right when the project is already sampled. The caller checks that something was received.
 */
export function expectedDailySpans(storedSpans7d: number, sampledOutSpans7d: number, ratePercent: number): number {
  return Math.round(((storedSpans7d + sampledOutSpans7d) / 7) * (ratePercent / 100));
}

/** The rate as typed (a dot decimal, up to 3 decimals, 0.1 to 100), or null. */
export function parseRate(text: string): number | null {
  const trimmed = text.trim();
  if (!RATE_SHAPE.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= MIN_RATE && value <= MAX_RATE ? value : null;
}

/** Why the typed text is not a rate, in words for the inline message; null when it is one. */
export function rateError(text: string): string | null {
  const trimmed = text.trim();
  const range = `Enter a rate between ${MIN_RATE} and ${MAX_RATE} percent.`;
  if (trimmed === '') return range;
  if (trimmed.includes(',')) return 'Use a dot as the decimal separator, for example 12.5.';
  if (/^\d+\.\d{4,}$/.test(trimmed)) return 'Use at most 3 decimals.';
  if (!RATE_SHAPE.test(trimmed)) return 'Enter a number, for example 25 or 12.5.';
  return parseRate(trimmed) === null ? range : null;
}
