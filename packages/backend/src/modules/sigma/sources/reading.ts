import type { SourceRow } from './claims.js';
import type { SourceRules } from './rule-files.js';

export interface SourceReading {
  /** Commit or release. */
  commit: string;
  /** Null when the commit is one already dealt with. */
  rules: SourceRules | null;
  publishedAt?: Date | null;
}

/** Reads a source, unless it is at one of these commits. */
export type SourceReader = (row: SourceRow, known: string[]) => Promise<SourceReading | null>;
