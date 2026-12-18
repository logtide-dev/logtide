import { formatTimestamp, getDisplayZoneLabel } from '$lib/utils/datetime';
import { methodTone, type SpanBadgeInfo } from './span-semantics';

/** Fixed row height of the trace table (Tailwind `h-9`, as the logs table); windowing relies on it. */
export const TRACE_ROW_HEIGHT = 36;

const HTTP_METHOD = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (.+)$/;

/** Splits "POST /api/checkout" into method and path; null for any other operation name. */
export function parseHttpMethod(operation: string | null): { method: string; path: string } | null {
  if (!operation) return null;
  const match = HTTP_METHOD.exec(operation);
  return match ? { method: match[1], path: match[2] } : null;
}

export function methodBadgeFor(method: string): SpanBadgeInfo {
  const label = method.toUpperCase();
  return { label, tone: methodTone(label), title: `HTTP method ${label}` };
}

/** Width of a duration bar, 0 to 100. A non-zero duration is always at least 2 so it stays visible. */
export function durationBarPercent(durationMs: number, maxMs: number): number {
  if (!(maxMs > 0) || !(durationMs > 0)) return 0;
  return Math.min(100, Math.max(2, (durationMs / maxMs) * 100));
}

/** Time column text, date and clock with milliseconds as in the logs table; the title adds the zone. */
export function startLabel(start: string): { text: string; title: string } {
  const d = new Date(start);
  const text = formatTimestamp(d, { precision: 'ms' });
  return { text, title: `${text} ${getDisplayZoneLabel(d)}` };
}
