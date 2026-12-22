import type { LogLevel } from '@logtide/shared';
import type { EngineType, LogSampleWindows } from '@logtide/reservoir';

export interface PatternLog {
  id: string;
  /** Epoch milliseconds. */
  time: number;
  service: string;
  level: string;
  message: string;
}

export interface PatternPeriod {
  logs: PatternLog[];
  /** Logs of the period, of which `logs` are a sample. */
  total: number;
  /** True when `logs` are all of them. */
  exact: boolean;
  totalEstimated: boolean;
  from: number;
  to: number;
  /** Set when the logs come from time windows of the period (see reservoir log-sample). */
  windows?: LogSampleWindows;
  /** The data does not go back to the start of the period (new project, retention). */
  partial?: boolean;
}

export interface PatternsInput {
  current: PatternPeriod;
  previous?: PatternPeriod;
  engine: EngineType;
}

export interface PatternsOptions {
  /** Time budget of the grouping. */
  budgetMs?: number;
  maxPatterns?: number;
}

export type PatternChangeKind = 'new' | 'gone' | 'up' | 'down' | 'steady';

export interface LogPattern {
  id: string;
  template: string;
  service: string;
  /** Logs of the current period, an estimate unless the sample is exact. */
  count: number;
  /** Part of the sampled logs, 0 to 1. */
  share: number;
  /** Logs of this pattern in the sample. */
  sampled: number;
  levels: Partial<Record<LogLevel, number>>;
  examples: string[];
  /** Sampled logs per time bucket, scaled like `count`. */
  trend: number[];
  /** The regex of `query`; empty when it is a text search or nothing. */
  regex: string;
  /** Query language condition that finds the logs of this pattern; null when none can. */
  query: string | null;
  /** True when `query` finds more or other logs than this pattern. */
  approximate: boolean;
  /** Absent when there are too few logs to say. `ratio` is current over previous rate. */
  change?: { kind: PatternChangeKind; ratio: number | null };
  /** Logs of this pattern in the comparison period. */
  previousCount?: number;
}

export type ComparisonStatus = 'ok' | 'not_enough_data' | 'incomplete';

export interface PatternsResult {
  patterns: LogPattern[];
  /** Logs of no listed pattern. */
  other: { count: number; share: number } | null;
  sampled: number;
  total: number;
  exact: boolean;
  totalEstimated: boolean;
  /** True when the grouping stopped at its time budget. */
  truncated: boolean;
  /** True when the period was too large to read: its logs come from time windows. */
  windowed: boolean;
  comparison?: {
    status: ComparisonStatus;
    sampled: number;
    total: number;
    totalEstimated: boolean;
    /** True when every log of the other period was grouped. */
    exact: boolean;
    /** Either period was read from time windows: only evenly spread patterns are compared. */
    windowed: boolean;
    /** Why there is not enough data, when it is not the number of logs. */
    partial: boolean;
    from: string;
    to: string;
  };
}
