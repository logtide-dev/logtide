import type { DetectionSourceKind } from './siem.js';
import type { SigmaLevel, SigmaStatus, PackCategory } from '../constants/sigma-constants.js';

/** Maximum size of a rule YAML document, in bytes (64 KiB). */
export const MAX_RULE_YAML_BYTES = 65536;

/** Time ranges the history preview accepts. */
export const PREVIEW_RANGES = ['24h', '7d'] as const;
export type PreviewRange = (typeof PREVIEW_RANGES)[number];

export type SigmaRuleSource = 'custom' | 'sigmahq' | 'pack';

export type SigmaRuleSortKey = 'title' | 'level' | 'hits7d' | 'lastFiredAt' | 'createdAt';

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
}

export interface SigmaRuleDetail extends SigmaRuleListItem {
  yaml: string;
  yamlReconstructed: boolean;
  editable: boolean;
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
