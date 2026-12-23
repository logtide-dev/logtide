/**
 * ATT&CK coverage: what the detection rules of an organization can find.
 */

import type { SigmaReadinessState } from './sigma-rules.js';

export type CoverageState = 'covered' | 'limited' | 'available' | 'not_covered';

/** Why a technique is only limited. */
export type CoverageReason =
  | 'test_only'
  | 'missing_fields'
  | 'no_logs'
  | 'readiness_unknown'
  | 'some_subtechniques'
  /** Every match of its rules in production is excepted, for good. */
  | 'excepted';

export interface TechniqueCoverage {
  id: string;
  name: string;
  tactics: string[];
  platforms: string[];
  state: CoverageState;
  reasons: CoverageReason[];
  /** Rules of the technique, those of its sub-techniques included. */
  ruleIds: string[];
  ruleCount: number;
  /** Detections in the chosen period, of rules and detectors. */
  detections: number;
  /** Those of an external tool (Wazuh): they say nothing about what LogTide covers. */
  externalDetections: number;
  subtechniques: TechniqueCoverage[];
}

export interface CoverageSummary {
  covered: number;
  limited: number;
  available: number;
  notCovered: number;
  total: number;
}

/** A rule that names at least one technique. */
export interface CoverageRuleInfo {
  id: string;
  title: string;
  level: string | null;
  state: 'draft' | 'test' | 'production' | 'off';
  supported: boolean;
  readiness: SigmaReadinessState | null;
  missing: string[];
  /** Out of the projects checked, those where it can match. */
  matchingProjects: number;
  projects: number;
  activeExceptions: number;
  /** Matches the active exceptions have suppressed so far. */
  suppressed: number;
  /** An exception that never expires catches everything the rule finds. */
  muted: boolean;
}

/** What the organization counts in its coverage. */
export interface AttackScope {
  /** ATT&CK platforms the organization does not have. */
  excludedPlatforms: string[];
  /** Also count Reconnaissance and Resource Development. */
  includePreAttack: boolean;
}

export interface CoverageResponse {
  scope: AttackScope;
  techniques: TechniqueCoverage[];
  summary: CoverageSummary;
  /** Identifiers of rules or detections that ATT&CK no longer has. */
  unknown: Array<{ id: string; ruleCount: number; detections: number }>;
  /** A technique's `ruleIds` point here. */
  rules: CoverageRuleInfo[];
  from: string;
  to: string;
}

/** A SigmaHQ rule that names a technique. */
export interface SigmaHQTechniqueRule {
  /** Path in the SigmaHQ repository, what POST /sigma/sync takes. */
  path: string;
  title: string;
  level: string | null;
  /** The organization already has it. */
  imported: boolean;
}

export interface SigmaHQTechniqueRules {
  release: string;
  /** False on a server with no SigmaHQ package: the rules are known but cannot be imported. */
  importable: boolean;
  rules: SigmaHQTechniqueRule[];
}
