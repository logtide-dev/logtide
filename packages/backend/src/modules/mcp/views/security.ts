import type {
  IncidentRiskAccount,
  DashboardStats,
  DetectionEvent,
  DetectionPackWithStatus,
  IncidentComment,
  IncidentHistoryEntry,
  IncidentListItem,
  SigmaRuleDetail,
  SigmaRuleListItem,
  SigmaRuleReadinessSummary,
} from '@logtide/shared';
import { isRestrictedTlp, outgoingView, suggestedPriority } from '@logtide/shared';
import type { McpAccessContext } from '../access-context.js';
import { truncateLog } from '../output.js';

const MCP_RED_HANDLING =
  'TLP:RED. Only for the people already involved: do not copy any of it into messages, tickets or other tools.';
export const MAX_MATCHED_FIELD_CHARS = 500;
const MAX_MATCHED_FIELDS = 30;
const MAX_TEXT_CHARS = 2000;
const MAX_COMMENT_CHARS = 1000;
const MAX_HISTORY_VALUE_CHARS = 200;
const MAX_IPS = 20;
export const MAX_YAML_CHARS = 20000;

export function iso(value: Date | string | null | undefined): string | null {
  return value ? new Date(value).toISOString() : null;
}

export function cut(value: string | null, max: number): string | null {
  if (value === null) return null;
  return value.length > max
    ? `${value.slice(0, max)} ...[truncated, ${(value.length - max).toLocaleString('en-US')} more chars]`
    : value;
}

/** Whether a project scoped (or project-less) row of an organization is inside what this context reaches. */
export function isRowReachable(
  ctx: McpAccessContext,
  row: { organizationId: string; projectId: string | null },
): boolean {
  if (row.projectId === null) return ctx.fullOrganizations.has(row.organizationId);
  return ctx.projects.some((p) => p.id === row.projectId && p.organizationId === row.organizationId);
}

function pickFields(source: unknown, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (source === null || typeof source !== 'object') return out;
  const record = source as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (value === null) out[key] = null;
  }
  return out;
}

/** Per IP records of the enrichment, through a field allowlist and a cap on the IP count. */
function viewIpRecords(value: Record<string, unknown> | null, keys: string[]): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null;
  const out: Record<string, unknown> = {};
  for (const [ip, record] of Object.entries(value).slice(0, MAX_IPS)) out[ip] = pickFields(record, keys);
  return out;
}

/**
 * crossProject: the incident links detections of projects the credential does
 * not reach, so every aggregate over its detections is left out.
 */
export function viewIncidentSummary(i: IncidentListItem, crossProject = false, account?: IncidentRiskAccount) {
  const aggregates = crossProject
    ? {}
    : {
        detectionCount: i.detectionCount,
        affectedServices: i.affectedServices,
        mitreTactics: i.mitreTactics,
        mitreTechniques: i.mitreTechniques,
      };
  // The credential was checked for access, so everything is shown, label first.
  const view = outgoingView(i, 'mcp');
  return {
    id: i.id,
    tlp: view.tlp,
    ...(isRestrictedTlp(view.tlp) && { handling: MCP_RED_HANDLING }),
    title: view.title,
    priority: view.priority ?? suggestedPriority(i.severity),
    caseReference: view.caseReference,
    severity: i.severity,
    status: i.status,
    source: i.source,
    projectId: i.projectId,
    projectName: i.project?.name ?? null,
    assigneeName: i.assignee?.name ?? null,
    ...aggregates,
    crossProject,
    // Only owners and admins get it: the caller looks it up for nobody else.
    ...(account && !crossProject && { riskAccount: account.name }),
    sourceRef: i.sourceRef ? { kind: i.sourceRef.kind, id: i.sourceRef.id, name: i.sourceRef.name } : null,
    // Set from the newest detection, which may belong to a project outside the context.
    lastEventAt: crossProject ? null : iso(i.lastEventAt),
    createdAt: iso(i.createdAt),
    resolvedAt: iso(i.resolvedAt),
  };
}

export function viewIncidentDetail(i: IncidentListItem, crossProject = false, account?: IncidentRiskAccount) {
  const summary = viewIncidentSummary(i, crossProject, account);
  const base = {
    acknowledgedAt: iso(i.acknowledgedAt),
    updatedAt: iso(i.updatedAt),
  };
  if (crossProject) return { ...summary, description: null, ...base };
  return {
    ...summary,
    ...base,
    description: cut(i.description, MAX_TEXT_CHARS),
    previousIncidentId: i.previousIncidentId ?? null,
    mergedIntoIncidentId: i.mergedIntoIncidentId ?? null,
    traceId: i.traceId,
    timeWindowStart: iso(i.timeWindowStart),
    timeWindowEnd: iso(i.timeWindowEnd),
    ipReputation: viewIpRecords(i.ipReputation, [
      'ip',
      'reputation',
      'abuseConfidenceScore',
      'country',
      'isp',
      'usageType',
      'source',
    ]),
    geoData: viewIpRecords(i.geoData, ['ip', 'country', 'countryCode', 'city', 'timezone', 'source']),
  };
}

export function viewIncidentComment(c: IncidentComment) {
  return {
    id: c.id,
    authorName: c.userName ?? null,
    comment: cut(c.comment, MAX_COMMENT_CHARS),
    edited: c.edited,
    createdAt: iso(c.createdAt),
  };
}

export function viewIncidentHistory(h: IncidentHistoryEntry, crossProject = false) {
  // Assignment values are user ids or emails, so only the fact of the change is shown. The
  // same for the description where the description itself is not shown.
  const hideValues = h.action === 'assignment_change' || (crossProject && h.action === 'description_change');
  const reason = h.metadata && typeof h.metadata.reason === 'string' ? h.metadata.reason : null;
  return {
    id: h.id,
    action: h.action,
    fieldName: h.fieldName,
    oldValue: hideValues ? null : cut(h.oldValue, MAX_HISTORY_VALUE_CHARS),
    newValue: hideValues ? null : cut(h.newValue, MAX_HISTORY_VALUE_CHARS),
    reason,
    actorName: h.userName ?? null,
    createdAt: iso(h.createdAt),
  };
}

function viewMatchedFields(fields: Record<string, unknown> | null) {
  if (!fields || typeof fields !== 'object') return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields).slice(0, MAX_MATCHED_FIELDS)) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (text === undefined) continue;
    out[key] =
      text.length > MAX_MATCHED_FIELD_CHARS ? `${text.slice(0, MAX_MATCHED_FIELD_CHARS)} ...[truncated]` : value;
  }
  return out;
}

/** A detection with the raw log content bounded; the log itself is reachable through get_log. */
export function viewDetection(d: DetectionEvent) {
  return {
    id: d.id,
    time: iso(d.time),
    projectId: d.projectId,
    sigmaRuleId: d.sigmaRuleId,
    sourceKind: d.sourceKind,
    ruleId: d.ruleId,
    logId: d.logId,
    severity: d.severity,
    category: d.category,
    ruleTitle: d.ruleTitle,
    ruleDescription: cut(d.ruleDescription, 500),
    mitreTactics: d.mitreTactics,
    mitreTechniques: d.mitreTechniques,
    service: d.service,
    logLevel: d.logLevel,
    logMessage: truncateLog({ message: d.logMessage ?? '' }).message,
    traceId: d.traceId,
    incidentId: d.incidentId,
    entities: d.entities?.map((e) => ({ type: e.type, value: e.value })) ?? null,
    matchedFields: viewMatchedFields(d.matchedFields),
  };
}

/** Whether the rule can match the logs of the last 7 days, and what they lack. Null: not checked yet. */
export function viewReadiness(r: SigmaRuleReadinessSummary | null | undefined) {
  if (!r) return null;
  return {
    state: r.state,
    missingFields: r.missing.slice(0, 20),
    projects: r.projects,
    projectsChecked: r.totalProjects,
    checkedAt: r.checkedAt,
  };
}

export function viewSigmaRuleSummary(r: SigmaRuleListItem) {
  return {
    id: r.id,
    projectId: r.projectId,
    sigmaId: r.sigmaId,
    title: r.title,
    description: cut(r.description, 500),
    level: r.level,
    status: r.status,
    enabled: r.enabled,
    state: r.state,
    source: r.source,
    packId: r.packId,
    tags: r.tags,
    mitreTactics: r.mitreTactics,
    mitreTechniques: r.mitreTechniques,
    hits7d: r.hits7d,
    lastFiredAt: r.lastFiredAt,
    exceptionCount: r.exceptionCount,
    readiness: viewReadiness(r.readiness),
    conversionStatus: r.conversionStatus,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/** Rule with its YAML. Never carries webhookUrl, emailRecipients or the linked alert rule. */
export function viewSigmaRuleDetail(r: SigmaRuleDetail) {
  const yamlTooLong = r.yaml.length > MAX_YAML_CHARS;
  return {
    ...viewSigmaRuleSummary(r),
    author: r.author,
    logsource: r.logsource,
    yaml: yamlTooLong ? r.yaml.slice(0, MAX_YAML_CHARS) : r.yaml,
    yamlTruncated: yamlTooLong,
    yamlReconstructed: r.yamlReconstructed,
    conversionNotes: cut(r.conversionNotes, 500),
    supported: r.supported,
    ignoresCount: r.ignoresCount,
    supportProblems: r.supportProblems.slice(0, 10).map((p) => ({ code: p.code, message: cut(p.message, 300) })),
    evaluationErrors: r.evaluationErrors,
    lastEvaluationError: cut(r.lastEvaluationError, 300),
    notices: r.notices,
  };
}

export function viewSecurityOverview(s: DashboardStats) {
  return {
    totalDetections: s.totalDetections,
    totalIncidents: s.totalIncidents,
    openIncidents: s.openIncidents,
    criticalIncidents: s.criticalIncidents,
    severityDistribution: s.severityDistribution,
    topThreats: s.topThreats.slice(0, 10).map((t) => ({
      ruleId: t.ruleId,
      sourceKind: t.sourceKind,
      ruleTitle: t.ruleTitle,
      count: t.count,
      severity: t.severity,
      mitreTactics: t.mitreTactics,
      mitreTechniques: t.mitreTechniques,
    })),
    affectedServices: s.affectedServices.slice(0, 10),
    mitreHeatmap: s.mitreHeatmap.slice(0, 20),
    timeline: s.timeline.map((b) => ({ timestamp: iso(b.timestamp), count: b.count })),
  };
}

/** Pack with its activation state. Thresholds and notification choices stay out. */
export function viewDetectionPack(p: DetectionPackWithStatus) {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    category: p.category,
    ruleCount: p.rules.length,
    enabled: p.enabled,
    activatedAt: p.activatedAt,
    generatedRulesCount: p.generatedRulesCount,
  };
}
