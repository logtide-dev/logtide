import type { SourceRow } from './claims.js';
import type { DiffOptions, SourceDiff, StoredRule } from './diff.js';
import type { SourceRules } from './rule-files.js';

/** What the differences are worked out against: the rules the organization has now. */
export interface DiffInput {
  stored: StoredRule[];
  options: DiffOptions;
}

export type CompareWith = (sigmaIds: string[]) => Promise<DiffInput>;

export type SourceReading =
  /** Read and compared in one go, by the thread that read it. */
  | { commit: string; diff: SourceDiff }
  /** The commit is one already dealt with when `rules` is null. */
  | { commit: string; rules: SourceRules | null; publishedAt?: Date | null };

/** Reads a source, unless it is at one of these commits. */
export type SourceReader = (row: SourceRow, known: string[], compareWith: CompareWith) => Promise<SourceReading | null>;
