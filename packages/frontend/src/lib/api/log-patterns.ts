import { getApiBaseUrl } from '$lib/config';
import type { LogLevel } from '@logtide/shared';

export type PatternComparison = 'previous' | 'day' | 'week' | 'custom';
export type PatternChangeKind = 'new' | 'gone' | 'up' | 'down' | 'steady';

export interface LogPattern {
  id: string;
  template: string;
  service: string;
  count: number;
  share: number;
  sampled: number;
  levels: Partial<Record<LogLevel, number>>;
  examples: string[];
  trend: number[];
  regex: string;
  /** Query language condition that finds the logs of this pattern; null when none can. */
  query: string | null;
  approximate: boolean;
  change?: { kind: PatternChangeKind; ratio: number | null };
  previousCount?: number;
}

export interface PatternsResponse {
  patterns: LogPattern[];
  other: { count: number; share: number } | null;
  sampled: number;
  total: number;
  exact: boolean;
  totalEstimated: boolean;
  truncated: boolean;
  /** The period was too large to read in full: its logs come from time windows. */
  windowed?: boolean;
  from: string;
  to: string;
  comparison?: {
    status: 'ok' | 'not_enough_data' | 'incomplete';
    sampled: number;
    total: number;
    totalEstimated: boolean;
    exact?: boolean;
    windowed?: boolean;
    partial?: boolean;
    from: string;
    to: string;
  };
}

export interface PatternsRequest {
  projectId: string[];
  q?: string;
  from: string;
  to: string;
  compare?: PatternComparison;
  compareFrom?: string;
  compareTo?: string;
}

export class PatternsError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'PatternsError';
  }

  /** The server gave up on time, as opposed to refusing or failing. */
  get timedOut(): boolean {
    return this.status === 503 || this.status === 504;
  }
}

export async function getLogPatterns(
  token: string | null,
  request: PatternsRequest,
  signal?: AbortSignal,
): Promise<PatternsResponse> {
  const params = new URLSearchParams();
  for (const id of request.projectId) params.append('projectId', id);
  for (const key of ['q', 'from', 'to', 'compare', 'compareFrom', 'compareTo'] as const) {
    const value = request[key];
    if (value) params.append(key, value);
  }
  const response = await fetch(`${getApiBaseUrl()}/logs/patterns?${params.toString()}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal,
  });
  if (!response.ok) {
    let message = response.status === 429 ? 'Too many requests. Wait a minute and try again.' : 'Could not load patterns';
    try {
      const body = (await response.json()) as { error?: unknown };
      if (response.status !== 429 && typeof body.error === 'string') message = body.error;
    } catch {
      // no JSON body
    }
    throw new PatternsError(message, response.status);
  }
  return response.json();
}
