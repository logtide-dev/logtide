/** What to tell someone whose preview or sample request failed. */
export function trialError(e: unknown, fallback: string): string {
  if (!(e instanceof Error)) return fallback;
  if ((e as { status?: number }).status !== 429) return e.message;
  // The request limiter answers with the bare status text.
  if (e.message === 'Too Many Requests') return 'Too many requests, try again in a moment';
  return /try again/i.test(e.message) ? e.message : `${e.message}. Try again in a moment`;
}
