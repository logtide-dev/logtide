import type { SigmaLevel, SigmaStatus, PackCategory } from '../constants/sigma-constants.js';

/** Maximum size of a rule YAML document, in bytes (64 KiB). */
export const MAX_RULE_YAML_BYTES = 65536;

/** Time ranges the history preview accepts. */
export const PREVIEW_RANGES = ['24h', '7d'] as const;
export type PreviewRange = (typeof PREVIEW_RANGES)[number];

export type SigmaRuleSource = 'custom' | 'sigmahq' | 'pack';

export type SigmaRuleSortKey = 'title' | 'level' | 'hits7d' | 'lastFiredAt' | 'createdAt';

/** One reason why a rule is not supported. */
export interface SigmaSupportProblem {
  code: string;
  message: string;
  path: string;
}

/** Whether a rule can match the logs of the last 7 days. An indication, not a promise. */
export type SigmaReadinessState = 'can_match' | 'missing_fields' | 'no_logs' | 'not_supported';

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
  webhookUrl: string | null;
  alertRuleId: string | null;
  conversionStatus: 'success' | 'partial' | 'failed' | null;
  conversionNotes: string | null;
  enabled: boolean;
  tags: string[] | null;
  mitreTactics: string[] | null;
  mitreTechniques: string[] | null;
  sigmahqPath?: string | null;
  createdAt: string;
  updatedAt: string;
  source: SigmaRuleSource;
  packId: string | null;
  hits7d: number;
  lastFiredAt: string | null;
  exceptionCount: number;
  /** Times the rule could not be evaluated, and the last reason. */
  evaluationErrors: number;
  lastEvaluationError: string | null;
  lastEvaluationErrorAt: string | null;
  /** False when the engine cannot evaluate the rule; it stays off. */
  supported: boolean;
  supportProblems: SigmaSupportProblem[];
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
  rules: Array<{ id: string; enabled: boolean; supported: boolean }>;
  /** More rules match than one bulk action takes. */
  truncated: boolean;
}

export interface SigmaRuleDetail extends SigmaRuleListItem {
  yaml: string;
  yamlReconstructed: boolean;
  editable: boolean;
  /** Author, source and licence, where the rule has them. */
  attribution?: {
    author: string | null;
    sourceUrl: string | null;
    license: { name: string; url: string | null } | null;
  };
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
 * Fields of an exception that look at the entities LogTide found in the log
 * (whatever field they came from) instead of at one field.
 */
export const EXCEPTION_ENTITY_FIELDS = ['entity.ip', 'entity.user', 'entity.host'] as const;

export interface ExceptionCondition {
  field: string;
  operator: ExceptionOperator;
  values: string[];
}

export interface SigmaException {
  id: string;
  ruleId: string;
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
  conditions: ExceptionCondition[];
  estimate: ExceptionEstimate | null;
}

export interface SigmaPreviewSample {
  id: string;
  time: string;
  projectId: string;
  service: string;
  level: string;
  message: string;
  matchedFields: Record<string, unknown>;
}

export interface SigmaRulePreviewResult {
  range: PreviewRange;
  from: string;
  to: string;
  scanned: number;
  matches: number;
  suppressed: number;
  truncated: boolean;
  truncatedReason: 'max_logs' | 'timeout' | null;
  samples: SigmaPreviewSample[];
}
