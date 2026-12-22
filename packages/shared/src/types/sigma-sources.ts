import type { SigmaRuleState } from './sigma-rules.js';

/** auto: applied every night. review: the changes wait for someone to accept them. */
export const SOURCE_UPDATE_MODES = ['auto', 'review'] as const;
export type SourceUpdateMode = (typeof SOURCE_UPDATE_MODES)[number];

export interface SourceProblem {
  /** Stable, for the interface to act on (AUTH, NOT_FOUND, BRANCH_NOT_FOUND...). */
  code: string;
  /** What happened and what to do about it. */
  message: string;
}

/** How a source of rules is doing. The same for a repository and for SigmaHQ. */
export interface SourceStatus {
  /** False = paused: nothing is synchronized, the rules stay as they are. */
  enabled: boolean;
  updateMode: SourceUpdateMode;
  /** State of the rules it adds. */
  initialState: SigmaRuleState;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  /** Null when it is paused. */
  nextCheckAt: string | null;
  /** A synchronization is running now. */
  syncing: boolean;
  /** Why the last synchronization failed, null when it did not. */
  problem: SourceProblem | null;
  failingSince: string | null;
  /** The run whose changes wait for a decision. */
  waitingRunId: string | null;
  rules: {
    total: number;
    /** In test or production. */
    running: number;
    /** The source no longer has them. */
    removed: number;
  };
}

export interface SigmaRepository extends SourceStatus {
  id: string;
  name: string;
  url: string;
  /** A branch or a tag, null for the default branch. */
  branch: string | null;
  /** '' is the whole repository. */
  folder: string;
  /** Null when its rules watch every project. */
  projectId: string | null;
  /** Null for a public repository. The token itself is never given back. */
  credentials: {
    /** The one set by hand; null = the usual one of the host. */
    username: string | null;
    /** False when the encryption key has changed: the token has to be entered again. */
    readable: boolean;
  } | null;
  /** Commit the rules are at. */
  currentCommit: string | null;
  /** Commit the repository is kept at, null when it follows the branch. */
  pinnedCommit: string | null;
  createdAt: string;
}

/** How SigmaHQ is kept up to date for the organization. */
export interface SigmaHQSource extends SourceStatus {
  /** Release the rules are at, for example "r2026-07-01". */
  currentRelease: string | null;
  pinnedRelease: string | null;
  /**
   * Rules taken before 1.10 from a version of SigmaHQ more recent than its last
   * release. They stay as they are until a release newer than them comes out.
   */
  newerThanRelease: number;
  /** Releases this server holds, newest first. Any other can be asked for by name. Empty when it has never reached GitHub. */
  releases: { tag: string; publishedAt: string | null }[];
}

export type SigmaSyncRunState = 'applied' | 'waiting' | 'dismissed' | 'replaced';
export type SigmaSyncChangeKind = 'added' | 'changed' | 'moved' | 'removed' | 'invalid';

export interface SigmaSyncRun {
  id: string;
  /** Null = SigmaHQ. */
  repositoryId: string | null;
  projectId: string | null;
  /** Commit, or SigmaHQ release, the run read. */
  commitHash: string | null;
  previousCommit: string | null;
  state: SigmaSyncRunState;
  /** Accepted, and being applied now. The state is still waiting. */
  applying: boolean;
  success: boolean;
  imported: number;
  failed: number;
  skipped: number;
  unsupported: number;
  added: number;
  /** Changed or moved. */
  changed: number;
  removed: number;
  invalid: number;
  startedBy: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  startedAt: string;
  finishedAt: string;
}

export interface SigmaSyncChange {
  id: string;
  kind: SigmaSyncChangeKind;
  path: string;
  previousPath: string | null;
  position: number;
  sigmaId: string | null;
  title: string | null;
  /** The rule it is about, null for a new one not applied yet or one since deleted. */
  ruleId: string | null;
  /** Why it is invalid, or what to know about it. */
  message: string | null;
}

export interface SigmaSyncChangeDetail extends SigmaSyncChange {
  beforeYaml: string | null;
  afterYaml: string | null;
}
