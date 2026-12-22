/**
 * Compliance tags: which controls a detection rule helps with. They help
 * collect evidence and say nothing about being compliant.
 */

/** Shown on every page and written in every export. */
export const COMPLIANCE_DISCLAIMER =
  'This helps you collect evidence. It is not a certification, an audit or legal advice, and it does not show that you comply with any law or standard.';

/** Detections are deleted after this long, so evidence goes back no further. */
export const DETECTION_RETENTION_DAYS = 180;

export const COMPLIANCE_FRAMEWORKS = [
  { id: 'nis2', name: 'NIS2' },
  { id: 'iso27001', name: 'ISO/IEC 27001:2022' },
  { id: 'gdpr', name: 'GDPR' },
  { id: 'soc2', name: 'SOC 2' },
  { id: 'pci-dss', name: 'PCI DSS 4.0' },
] as const;

export type ComplianceFrameworkId = (typeof COMPLIANCE_FRAMEWORKS)[number]['id'];

/** 'proposed' waits for an admin. */
export type ComplianceTagStatus = 'proposed' | 'confirmed' | 'dismissed';
export type ComplianceTagOrigin = 'pack' | 'technique' | 'manual';

export interface ComplianceRule {
  ruleId: string;
  title: string;
  state: 'draft' | 'test' | 'production' | 'off';
  status: ComplianceTagStatus;
  origin: ComplianceTagOrigin;
}

export interface ComplianceControl {
  /** Identifier in the framework, such as "A.8.15". */
  id: string;
  /** One line in LogTide's own words, never the text of the standard. */
  description: string;
  rules: ComplianceRule[];
  /** What the confirmed rules found in the period. */
  detections: number;
  incidentsOpen: number;
  incidentsClosed: number;
  /** Marked false positive: left out of every other number. */
  incidentsFalsePositive: number;
  /** Null when no incident was closed. */
  meanSecondsToClose: number | null;
}

export interface ComplianceReport {
  framework: ComplianceFrameworkId;
  name: string;
  disclaimer: string;
  controls: ComplianceControl[];
  /** Rules that can be tagged by hand. */
  rules: Array<{ id: string; title: string }>;
  from: string;
  to: string;
  /** Where evidence starts: later than `from` when older detections are gone. */
  evidenceFrom: string;
  organizationName: string;
  /** Null when the report is about all projects. */
  projectName: string | null;
  logRetentionDays: number;
  /** Null when the audit log is not cut by age. */
  auditRetentionDays: number | null;
}
