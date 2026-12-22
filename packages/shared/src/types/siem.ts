import type { Severity, IncidentStatus } from '../constants/siem-constants.js';
import type { PackCategory } from '../constants/sigma-constants.js';
import type { IncidentSource } from '../constants/monitoring-constants.js';
import type { PanelTimeRange } from './dashboard.js';
import type { IncidentPriority, Tlp } from './incident.js';

/** What a detection comes from: a Sigma rule, a detector or a rule of an external tool. */
export type DetectionSourceKind = 'sigma' | 'detector' | 'external';

/**
 * What the Source filter of the detections takes: Sigma rules, detectors, Wazuh,
 * and the rules of any other receiver.
 */
export const DETECTION_SOURCE_FILTERS = ['sigma', 'detector', 'wazuh', 'external'] as const;
export type DetectionSourceFilter = (typeof DETECTION_SOURCE_FILTERS)[number];

export interface DetectionEvent {
  id: string;
  time: Date | string;
  organizationId: string;
  projectId: string | null;
  /** Null for a detection of a detector or of an external tool. */
  sigmaRuleId: string | null;
  sourceKind: DetectionSourceKind;
  /** Id of the rule, the detector or the external rule: what filters and exceptions take. */
  ruleId: string;
  logId: string;
  severity: Severity;
  ruleTitle: string;
  ruleDescription: string | null;
  mitreTactics: string[] | null;
  mitreTechniques: string[] | null;
  service: string;
  logLevel: string;
  logMessage: string;
  traceId: string | null;
  matchedFields: Record<string, unknown> | null;
  incidentId: string | null;
  category: PackCategory;
  /** Time of the log; `time` is when the detection was stored. Null before 1.10. */
  logTime?: Date | string | null;
  /** Addresses, users and hosts found in the log. Null before 1.10. */
  entities?: DetectionEntity[] | null;
  /** The entity the detection is grouped by (the service when there is no other). */
  primaryEntity?: DetectionEntityRef | null;
  /** Made by a rule in test: it opened nothing, notified nobody and counts nowhere. */
  isTest?: boolean;
  /** Author of the rule, when it has one (the rule license asks to keep it). */
  ruleAuthor?: string;
}

export type DetectionEntityType = 'ip' | 'user' | 'host' | 'service';

export interface DetectionEntityRef {
  type: DetectionEntityType;
  value: string;
}

export interface DetectionEntity extends DetectionEntityRef {
  isPublicIp: boolean;
}

/** Identifies one row of the grouped list; send it back to act on all its detections. */
export interface DetectionGroupRef {
  /** One of the two is required: `ruleId` is the id of any source, `sigmaRuleId` only of a Sigma rule. */
  ruleId?: string;
  sigmaRuleId?: string | null;
  projectId: string | null;
  service: string;
  severity: Severity;
  entity: DetectionEntityRef | null;
  incidentId: string | null;
  from: string;
  to: string;
}

export interface DetectionGroup extends DetectionGroupRef {
  ruleId: string;
  sigmaRuleId: string | null;
  sourceKind: DetectionSourceKind;
  ruleTitle: string;
  category: PackCategory;
  count: number;
  /** Id of the newest detection. */
  latestDetectionId: string;
}

/** An address many clients seem to come through; only an admin can say it is a proxy. */
export interface ProxySuggestion {
  /** What to add to the proxies: the address, or the range of the provider. */
  entry: string;
  provider: string | null;
  /** Different public addresses forwarded by it in the last 7 days. */
  clients: number;
  detections: number;
  lastSeen: string;
}

/** What marking an incident as false positive, without exceptions, silences for 24 hours. */
export interface IncidentMuteEffect {
  /** Addresses, users and hosts already in the incident. New ones are not silenced. */
  entities: number;
  rules: number;
  /** Set once it was marked. */
  until: string | null;
  /** Detections stored since then that opened nothing and told nobody. */
  silenced: number;
}

/** What an incident holds, counted over all its detections. */
export interface IncidentDetectionSummary {
  total: number;
  rules: {
    /** Id of the rule, the detector or the external rule. */
    ruleId: string;
    sourceKind: DetectionSourceKind;
    title: string;
    severity: Severity;
    count: number;
    lastTime: string;
    deleted: boolean;
    author?: string;
  }[];
  services: { name: string; count: number }[];
  entities: (DetectionEntityRef & { count: number })[];
}

export interface CreateDetectionEventInput {
  organizationId: string;
  projectId?: string | null;
  /** Exactly one of the three. */
  sigmaRuleId?: string;
  detectorId?: string;
  externalRuleId?: string;
  logId: string;
  severity: Severity;
  ruleTitle: string;
  ruleDescription?: string | null;
  mitreTactics?: string[] | null;
  mitreTechniques?: string[] | null;
  service: string;
  logLevel: string;
  logMessage: string;
  traceId?: string | null;
  matchedFields?: Record<string, unknown> | null;
  category?: PackCategory;
  /** 'apart' keeps the detection out of incidents (rules in their quiet period). */
  groupingState?: 'apart';
}

export interface Incident {
  id: string;
  /** Chosen by hand; without it the one proposed from the severity applies. */
  priority?: IncidentPriority | null;
  tlp?: Tlp | null;
  /** Ticket of another system, text or link. */
  caseReference?: string | null;
  organizationId: string;
  projectId: string | null;
  title: string;
  description: string | null;
  severity: Severity;
  status: IncidentStatus;
  assigneeId: string | null;
  traceId: string | null;
  timeWindowStart: Date | string | null;
  timeWindowEnd: Date | string | null;
  detectionCount: number;
  affectedServices: string[] | null;
  mitreTactics: string[] | null;
  mitreTechniques: string[] | null;
  ipReputation: Record<string, unknown> | null;
  geoData: Record<string, unknown> | null;
  source: IncidentSource;
  monitorId: string | null;
  /** Alert rule behind an `alert` incident; null for every other source or after the rule was deleted. */
  alertRuleId: string | null;
  /** Receiver behind an `external` incident; null after it was deleted. */
  receiverId?: string | null;
  /** The source's own page about an `external` incident, http or https. */
  externalUrl?: string | null;
  /** Host behind a `hardware` incident; null for every other source or after the host was deleted. Optional for pre-1.7 payloads. */
  hardwareHostId?: string | null;
  /** Incident of the same attacker that was closed or too old when this one opened. */
  previousIncidentId?: string | null;
  /** Where this incident went when it was merged. */
  mergedIntoIncidentId?: string | null;
  /** New detections no longer raise the severity. */
  severitySetByHand?: boolean;
  acknowledgedAt: Date | string | null;
  acknowledgedBy: string | null;
  resolvedBy: string | null;
  /** Time of the newest event behind the incident (detection, alert trigger, monitor check). */
  lastEventAt: Date | string;
  createdAt: Date | string;
  updatedAt: Date | string;
  resolvedAt: Date | string | null;
}

export interface CreateIncidentInput {
  organizationId: string;
  projectId?: string | null;
  title: string;
  description?: string | null;
  severity: Severity;
  status?: IncidentStatus;
  assigneeId?: string | null;
  traceId?: string | null;
  timeWindowStart?: Date | string | null;
  timeWindowEnd?: Date | string | null;
  affectedServices?: string[];
  mitreTactics?: string[];
  mitreTechniques?: string[];
  source?: IncidentSource;
  monitorId?: string | null;
}

export interface UpdateIncidentInput {
  title?: string;
  description?: string | null;
  severity?: Severity;
  status?: IncidentStatus;
  assigneeId?: string | null;
}

export interface IncidentFilters {
  organizationId: string;
  projectId?: string | null;
  status?: IncidentStatus | IncidentStatus[];
  severity?: Severity | Severity[];
  assigneeId?: string | null;
  service?: string;
  technique?: string;
  limit?: number;
  offset?: number;
}

export interface IncidentComment {
  id: string;
  incidentId: string;
  /** null once the author deleted the account: the comment stays with the incident. */
  userId: string | null;
  comment: string;
  edited: boolean;
  editedAt: Date | string | null;
  createdAt: Date | string;
  userName?: string | null;
  userEmail?: string | null;
}

export interface CreateIncidentCommentInput {
  incidentId: string;
  userId: string;
  comment: string;
}

export interface IncidentHistoryEntry {
  id: string;
  incidentId: string;
  userId: string | null;
  action: string;
  fieldName: string | null;
  oldValue: string | null;
  newValue: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date | string;
  userName?: string;
  userEmail?: string;
}

export interface TopThreat {
  ruleId: string;
  sourceKind: DetectionSourceKind;
  ruleTitle: string;
  count: number;
  severity: Severity;
  mitreTactics: string[] | null;
  mitreTechniques: string[] | null;
}

export interface TimelineBucket {
  timestamp: Date | string;
  count: number;
  /** Daily buckets only (windows over 14 days): the zone whose day this is. */
  dayZone?: string;
  /** The first day, when the window starts inside it. */
  partial?: true;
}

export interface AffectedService {
  serviceName: string;
  detectionCount: number;
  incidents: number;
  criticalCount: number;
  highCount: number;
}

export interface SeverityDistribution {
  severity: Severity;
  count: number;
  percentage: number;
}

export interface MitreHeatmapCell {
  technique: string;
  tactic: string;
  count: number;
}

export interface DashboardStats {
  topThreats: TopThreat[];
  timeline: TimelineBucket[];
  affectedServices: AffectedService[];
  severityDistribution: SeverityDistribution[];
  mitreHeatmap: MitreHeatmapCell[];
  totalDetections: number;
  totalIncidents: number;
  openIncidents: number;
  criticalIncidents: number;
  /** Security rules that raise alerts, to tell "no rules" from "nothing found". */
  enabledRules: number;
}

export interface DashboardFilters {
  organizationId: string;
  projectId?: string | null;
  // The SIEM dashboard API keeps offering 24h/7d/30d; the wider union exists
  // for the detection_events custom-dashboard panel (#305).
  timeRange: PanelTimeRange;
  /** A window chosen by hand; both or neither. It wins over `timeRange`. */
  from?: Date;
  to?: Date;
  severity?: Severity[];
  /** Daily timeline buckets by the days of this zone; UTC days without it. */
  timeZone?: string;
}

export interface IpReputationData {
  ip: string;
  reputation: 'clean' | 'suspicious' | 'malicious';
  abuseConfidenceScore?: number;
  country?: string;
  isp?: string;
  domain?: string;
  usageType?: string;
  source: 'IPsum' | 'NetAPI' | 'AbuseIPDB' | 'manual';
  // Licence notice of the source that produced the verdict (NetAPI: CC BY 4.0)
  attribution?: {
    name: string;
    license: string;
    url: string;
  };
  lastChecked: Date | string;
}

export interface GeoIpData {
  ip: string;
  country: string;
  countryCode: string;
  city: string | null;
  latitude: number;
  longitude: number;
  timezone: string | null;
  source: 'GeoLite2' | 'MaxMind' | 'manual';
}
