import { parseLogQuery } from '@logtide/shared';
import type { LogPattern, PatternsResponse } from '$lib/api/log-patterns';

/**
 * `q` with `clause` as one more condition on all of it, the query wrapped in
 * parentheses when it has an OR or groups. Null when the two cannot be one
 * query (for example more regexes than a query may hold).
 */
export function addCondition(q: string, clause: string): string | null {
  const base = q.trim();
  if (base && !parseLogQuery(base).ok) return null;
  const head = /(^|\s)OR(\s|$)|(^|\s)-?\(/.test(base) ? `(${base})` : base;
  const next = head ? `${head} ${clause}` : clause;
  return parseLogQuery(next).ok ? next : null;
}

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 });

/** A count of logs; estimates are short and start with `~`. */
export function countText(count: number, exact: boolean): string {
  return exact ? count.toLocaleString('en-US') : `~${compact.format(count)}`;
}

export function changeText(change: LogPattern['change']): string | null {
  if (!change) return null;
  if (change.kind === 'new') return 'New';
  if (change.kind === 'gone') return 'Gone';
  if (change.ratio === null) return null;
  const percent = Math.round((change.ratio - 1) * 100);
  return `${percent > 0 ? '+' : ''}${percent.toLocaleString('en-US')}%`;
}

export function summaryText(
  result: Pick<PatternsResponse, 'sampled' | 'total' | 'exact' | 'totalEstimated'>,
): string {
  const sampled = result.sampled.toLocaleString('en-US');
  if (result.exact) return `${sampled} ${result.sampled === 1 ? 'log' : 'logs'}, all read`;
  const total = `${result.totalEstimated ? '~' : ''}${compact.format(result.total)}`;
  return `${sampled} of ${total} logs sampled`;
}
