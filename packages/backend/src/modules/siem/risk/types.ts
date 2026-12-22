import type { Severity } from '@logtide/shared';

/** One stored detection, as far as the score of one entity is concerned. */
export interface ScoredDetection {
  id: string;
  /** Source id of the detection (Sigma rule, detector or external rule). */
  ruleId: string;
  severity: Severity;
  /** Time written by the sender. */
  occurredAt: Date;
  /** Time the server stored the detection, from the server clock. */
  recordedAt: Date;
  /** ATT&CK tactic names, any case, `-` or `_`. */
  tactics: string[];
  falsePositive?: boolean;
}

export interface Contribution {
  detectionId: string;
  ruleId: string;
  severity: Severity;
  /** Time the points decay from. */
  at: Date;
  /** Which detection of its rule this is, within the 7 days up to it. */
  repeat: number;
  /** Whole points. The contributions add up to the score. */
  points: number;
}

export interface RiskScore {
  score: number;
  /** Distinct tactics among the counted detections. */
  tactics: string[];
  multiplier: number;
  contributions: Contribution[];
}

export type EntityType = 'ip' | 'host' | 'user';

/** A group of entities of one type with its own threshold. */
export interface EntityGroup {
  entityType: EntityType;
  threshold: number;
  /** Exact values, patterns with `*`, and for IPs addresses or CIDR ranges. */
  members: string[];
}
