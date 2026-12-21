/**
 * Human duration: `0.41ms`, `123ms`, `1.23s`, `1.5m`. Rounds, never prints raw
 * floats. Under a millisecond two significant digits (spans stored with
 * microseconds); zero (a span stored in whole milliseconds), non-finite or
 * negative input reads as `<1ms`.
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '<1ms';
  if (ms < 1) return ms < 0.01 ? '<0.01ms' : `${Number(ms.toPrecision(2))}ms`;
  const rounded = Math.round(ms);
  if (rounded < 1000) return `${rounded}ms`;
  if (ms < 60000) {
    const seconds = Math.round((ms / 1000) * 100) / 100;
    if (seconds >= 60) return '1m';
    return `${seconds}s`;
  }
  const minutes = Math.round((ms / 60000) * 10) / 10;
  return `${minutes}m`;
}
