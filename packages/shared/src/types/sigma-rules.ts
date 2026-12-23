import type { DetectionSourceKind } from './siem.js';
import type { SigmaLevel, SigmaStatus, PackCategory } from '../constants/sigma-constants.js';

/** Maximum size of a rule YAML document, in bytes (64 KiB). */
export const MAX_RULE_YAML_BYTES = 65536;

/** Time ranges the history preview accepts. */
export const PREVIEW_RANGES = ['24h', '7d', '30d'] as const;
export type PreviewRange = (typeof PREVIEW_RANGES)[number];

/**
 * draft and off do not run. test runs and records detections apart: they open
 * nothing, notify nobody and count nowhere. production does all of it.
 */
export const SIGMA_RULE_STATES = ['draft', 'test', 'production', 'off'] as const;
export type SigmaRuleState = (typeof SIGMA_RULE_STATES)[number];

/** Logs saved on a rule to try it on, at most. */
export const MAX_RULE_SAMPLES = 20;
/** Minimum time between two notices of one rule, unless it says otherwise. */
export const DEFAULT_NOTICE_COOLDOWN_SECONDS = 300;
export const MAX_NOTICE_COOLDOWN_SECONDS = 86_400;
/** Versions kept per rule. */
export const MAX_RULE_VERSIONS = 50;

export type SigmaRuleSource = 'custom' | 'sigmahq' | 'pack' | 'repository';

export type SigmaRuleSortKey = 'title' | 'level' | 'hits7d' | 'lastFiredAt' | 'createdAt';

/** One reason why a rule is not supported. */
export interface SigmaSupportProblem {
  code: string;
  message: string;
  path: string;
}

/**
 * Whether a rule can match the logs of the last 7 days, best first. An
 * indication, not a promise. The only list: a new state goes here and in the
 * CHECK of sigma_rule_readiness, and the tests name every other place.
 */
export const SIGMA_READINESS_STATES = [
  'can_match',
  'missing_fields',
  /** A service it may read from was not looked at yet, or could not be: tried again later. */
  'unknown',
  'no_logs',
  'not_supported',
] as const;

export type SigmaReadinessState = (typeof SIGMA_READINESS_STATES)[number];

export interface SigmaRuleReadinessSummary {
  /** The best state over the projects looked at. */
  state: SigmaReadinessState;
  /** Fields the logs lack, for missing_fields. */
  missing: string[];
  /** Projects in that state, out of totalProjects computed. */
  projects: number;
  totalProjects: number;
  checkedAt: string;
}

/** What an organization changed on a SigmaHQ or pack rule. Null keeps the source's value. */
export interface SigmaRuleOverride {
  level: SigmaLevel | null;
  /** The projects the rule runs in, in place of the source's scope. */
  projectIds: string[] | null;
  notes: string | null;
  emailRecipients: string[] | null;
  channelIds: string[] | null;
  /** Minimum time between two notices of the rule. */
  noticeCooldownSeconds?: number | null;
  /** The source's level when the level was overridden. */
  sourceLevel: SigmaLevel | null;
  /** The source changed its level since: the override still applies. */
  sourceLevelChanged: boolean;
  updatedAt: string;
  updatedBy: string | null;
}

export interface SigmaRuleListItem {
  id: string;
  organizationId: string;
  projectId: string | null;
  sigmaId: string | null;
  title: string;
  description: string | null;
  author: string | null;
  date: string | null;
  level: SigmaLevel;
  status: SigmaStatus | null;
  logsource: Record<string, unknown>;
  detection: Record<string, unknown>;
  emailRecipients: string[] | null;
  /** An address set by an earlier version. It is never called: it can be made a channel. */
  webhookUrl: string | null;
  alertRuleId: string | null;
  conversionStatus: 'success' | 'partial' | 'failed' | null;
  conversionNotes: string | null;
  /** True only in production, that is when the rule notifies. */
  enabled: boolean;
  state: SigmaRuleState;
  /** Null when the rule has been in this state since before states existed. */
  stateChangedAt: string | null;
  tags: string[] | null;
  mitreTactics: string[] | null;
  mitreTechniques: string[] | null;
  sigmahqPath?: string | null;
  /** The git repository it is synchronized from, and its file there. */
  repositoryId?: string | null;
  repositoryPath?: string | null;
  /** The source no longer has the rule since then. */
  sourceRemovedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  source: SigmaRuleSource;
  packId: string | null;
  /** Detections of the last 7 days, without those made in test. */
  hits7d: number;
  /** Detections made in test in the last 7 days. */
  testHits7d: number;
  lastFiredAt: string | null;
  exceptionCount: number;
  /** Times the rule could not be evaluated, and the last reason. */
  evaluationErrors: number;
  lastEvaluationError: string | null;
  lastEvaluationErrorAt: string | null;
  /** False when the engine cannot evaluate the rule; it stays off. */
  supported: boolean;
  supportProblems: SigmaSupportProblem[];
  /** Not supported, but kept running as before: its count or time window is not applied. */
  ignoresCount: boolean;
  /** Until then detections are recorded but open nothing and notify nobody. */
  quietUntil: string | null;
  /**
   * The tuning of a synced rule, else null. `level` and `emailRecipients` above
   * are then the tuned ones, and `original` holds the source's.
   */
  override?: SigmaRuleOverride | null;
  original?: { level: SigmaLevel; emailRecipients: string[] | null; projectId: string | null } | null;
  /** Null until computed. With a project filter, that project's. */
  readiness?: SigmaRuleReadinessSummary | null;
}

/** Every rule the filters of the list match, for actions on all of them. */
export interface SigmaRuleMatching {
  rules: Array<{ id: string; enabled: boolean; state: SigmaRuleState; supported: boolean }>;
  /** More rules match than one bulk action takes. */
  truncated: boolean;
}

export interface SigmaRuleDetail extends SigmaRuleListItem {
  /** Other rules with the same `webhookUrl`. */
  sameWebhookRules?: number;
  yaml: string;
  yamlReconstructed: boolean;
  editable: boolean;
  /**
   * An alert rule some synchronizations created next to the rule. It is paused
   * when the rule leaves production and resumes when the rule comes back.
   */
  linkedAlert: { id: string; name: string; enabled: boolean; pausedByState: boolean } | null;
  notices: SigmaRuleNotices;
  samples: SigmaRuleSampleCounts;
  /** Author, source and licence, where the rule has them. */
  attribution?: {
    author: string | null;
    sourceUrl: string | null;
    license: { name: string; url: string | null } | null;
  };
}

/** The brake on the notices of a rule. Notices of incidents do not go through it. */
export interface SigmaRuleNotices {
  /** Minimum time between two notices; null = DEFAULT_NOTICE_COOLDOWN_SECONDS. */
  cooldownSeconds: number | null;
  /** Notices held back since the last one that went out. */
  held: number;
  lastHeldAt: string | null;
  lastSentAt: string | null;
}

export interface SigmaRuleSampleCounts {
  total: number;
  /** Samples whose last try did not go as expected. */
  failing: number;
}

/** A log saved on a rule, which must or must not make it fire. */
export interface SigmaRuleSample {
  id: string;
  ruleId: string;
  /** Project whose mappings apply to it; null = the organization's. */
  projectId: string | null;
  name: string | null;
  /** The log as the engine sees it, masked. */
  log: SigmaSampleLog;
  shouldMatch: boolean;
  /** Null when never tried, or when the rule could not be evaluated. */
  lastMatched: boolean | null;
  lastError: string | null;
  lastCheckedAt: string | null;
  /** The last try went as expected; null when there is none. */
  passed: boolean | null;
  createdBy: string | null;
  createdAt: string;
}

export interface SigmaSampleLog {
  service?: string;
  level?: string;
  message: string;
  time?: string;
  metadata?: Record<string, unknown>;
}

export type SigmaRuleVersionOrigin = 'created' | 'edited' | 'synced' | 'pack' | 'restored' | 'upgrade' | 'before';

export interface SigmaRuleVersion {
  version: number;
  origin: SigmaRuleVersionOrigin;
  /** Commit the change came from, for a synchronized rule. */
  sourceCommit: string | null;
  restoredFrom: number | null;
  author: { id: string; name: string } | null;
  createdAt: string;
  /** The definition the rule has now. */
  current: boolean;
}

export interface SigmaRuleVersionDetail extends SigmaRuleVersion {
  yaml: string;
  /** The version before it, null for the first one kept. */
  previousYaml: string | null;
}

/** What a rule did in test: read before it goes to production. */
export interface SigmaRuleTestSummary {
  ruleId: string;
  title: string;
  state: SigmaRuleState;
  /** When it entered test. */
  since: string | null;
  /** Start of the period counted: detections made in test are kept 30 days. */
  countedFrom: string;
  detections: number;
  services: { service: string; detections: number }[];
  lastDetectionAt: string | null;
  /** Incidents it would have opened by itself. */
  incidents: number;
  /** Too many detections to work the incidents out from all of them. */
  incidentsAtLeast: boolean;
}

export interface SigmaRuleListQuery {
  organizationId: string;
  page?: number;
  pageSize?: number;
  search?: string;
  severity?: SigmaLevel[];
  tactic?: string[];
  source?: SigmaRuleSource[];
  category?: PackCategory[];
  enabled?: boolean;
  state?: SigmaRuleState[];
  supported?: boolean;
  quiet?: boolean;
  fired?: boolean;
  readiness?: SigmaReadinessState[];
  projectId?: string;
  sortBy?: SigmaRuleSortKey;
  sortOrder?: 'asc' | 'desc';
}

/** `cidr`: addresses or ranges, IPv4 and IPv6. */
export type ExceptionOperator = 'equals' | 'contains' | 'in' | 'cidr';

/**
 * Fields of an exception that look at the address, user or host a detection is
 * about, as grouping chooses it, whatever field it came from. Other addresses
 * of the same log do not count: the client can write those.
 */
export const EXCEPTION_ENTITY_FIELDS = ['entity.ip', 'entity.user', 'entity.host'] as const;

export interface ExceptionCondition {
  field: string;
  operator: ExceptionOperator;
  values: string[];
}

/** An exception of a detection source: a Sigma rule, a detector or an external rule. */
export interface SigmaException {
  id: string;
  /** Id of the rule, the detector or the external rule. */
  ruleId: string;
  sourceKind: DetectionSourceKind;
  conditions: ExceptionCondition[];
  reason: string | null;
  expiresAt: string | null;
  hitCount: number;
  lastHitAt: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface SigmaExceptionListItem extends SigmaException {
  ruleTitle: string;
  /** Project of the rule, null for a rule of the whole organization. */
  projectId: string | null;
  createdByName: string | null;
}

/** How many stored detections of a rule an exception would have kept out. */
export interface ExceptionEstimate {
  /** Newest detections of the last `days` days that were compared. */
  scanned: number;
  excluded: number;
  /** A condition looks at a field that is not stored with the detection. */
  unknown: number;
  /** There were more detections than the ones compared. */
  truncated: boolean;
  days: number;
}

/** What the false positive dialog proposes for one rule of an incident. */
export interface FalsePositiveProposal {
  ruleId: string;
  ruleTitle: string;
  /** Detections of the rule in the incident. */
  count: number;
  /** The rule was deleted: no exception possible. */
  deleted: boolean;
  services: { name: string; count: number }[];
  entities: { type: 'ip' | 'user' | 'host' | 'service'; value: string; count: number }[];
  /** Empty when no exception is narrow enough to propose: `noProposal` says why. */
  conditions: ExceptionCondition[];
  /** `many`: too many addresses or users. `shared`: only what others use too (private address, proxy, user, host, service). */
  noProposal: 'many' | 'shared' | null;
  estimate: ExceptionEstimate | null;
}

/** Days a new exception lasts, wherever it is made, unless somebody chooses otherwise. */
export const EXCEPTION_DAYS = 30;

export interface SigmaPreviewSample {
  id: string;
  time: string;
  projectId: string;
  service: string;
  level: string;
  message: string;
  matchedFields: Record<string, unknown>;
  /** Addresses, users and hosts in the log, to make an exception on `entity.ip` and the like. */
  entities?: { type: 'ip' | 'user' | 'host' | 'service'; value: string }[];
}

export interface SigmaRulePreviewResult {
  range: PreviewRange;
  from: string;
  to: string;
  scanned: number;
  /** All the matches found; `samples` holds the newest 20. */
  matches: number;
  suppressed: number;
  /** Logs the rule could not be run on in full: the count is then not complete. */
  notEvaluated?: number;
  evaluationError?: string | null;
  truncated: boolean;
  truncatedReason: 'max_logs' | 'timeout' | null;
  /** How far back the scan got; equal to `from` when it covered the range. */
  scannedFrom: string;
  samples: SigmaPreviewSample[];
}
