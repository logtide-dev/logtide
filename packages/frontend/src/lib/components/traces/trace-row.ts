import { formatTimestamp, getDisplayZoneLabel } from '$lib/utils/datetime';
import { methodTone, type SpanBadgeInfo } from './span-semantics';

/** Fixed row height of the trace table (Tailwind `h-8`); windowing relies on it. */
export const TRACE_ROW_HEIGHT = 32;

export type PageSize = 50 | 100 | 200;
export const PAGE_SIZES: readonly PageSize[] = [50, 100, 200];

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

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Start column text: the clock with milliseconds, plus the date when the trace did not
 * start on the same day as `now` in the display zone. The title is the full timestamp.
 */
export function startLabel(start: string, now: Date = new Date()): { text: string; title: string } {
  const d = new Date(start);
  const title = `${formatTimestamp(d, { precision: 'ms' })} ${getDisplayZoneLabel(d)}`;
  const sameDay =
    formatTimestamp(d, { dateOnly: true }) === formatTimestamp(now, { dateOnly: true }) &&
    Math.abs(now.getTime() - d.getTime()) < 2 * DAY_MS;
  return { text: formatTimestamp(d, { precision: 'ms', withDate: !sameDay }), title };
}
