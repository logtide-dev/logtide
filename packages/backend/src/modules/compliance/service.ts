/**
 * Compliance tags of an organization's rules and the evidence behind each
 * control. Every query carries the organization id.
 *
 * Only what an admin decided is stored. A security rule without a decision on a
 * control it is about is tagged when it comes from a pack, and proposed
 * otherwise, so synchronizations and new rules need no extra step.
 */

import { sql } from 'kysely';
import {
  COMPLIANCE_DISCLAIMER,
  COMPLIANCE_FRAMEWORKS,
  DETECTION_RETENTION_DAYS,
  techniqueIdsFromTags,
  type ComplianceControl,
  type ComplianceFrameworkId,
  type ComplianceReport,
  type ComplianceRule,
} from '@logtide/shared';
import { db } from '../../database/connection.js';
import { appliesToProject, loadRuleScopes } from '../sigma/override-scope.js';
import { classifySource } from '../sigma/yaml.js';
import { csvCell } from '../sigma/sync-results.js';
import { CONTROLS, findControl, proposedControls } from './mapping.js';

export interface ReportQuery {
  organizationId: string;
  framework: ComplianceFrameworkId;
  projectId?: string;
  from: Date;
  to: Date;
}

export class ComplianceError extends Error {
  constructor(message: string, readonly statusCode: 400 | 404 = 400) {
    super(message);
    this.name = 'ComplianceError';
  }
}

async function loadRules(organizationId: string, projectId?: string) {
  const [rows, scopes] = await Promise.all([
    db
      .selectFrom('sigma_rules')
      .select([
        'id',
        'title',
        'state',
        'category',
        'project_id',
        'sigma_id',
        'sigmahq_path',
        'repository_id',
        'mitre_techniques',
        'tags',
      ])
      .where('organization_id', '=', organizationId)
      .orderBy('title')
      .execute(),
    loadRuleScopes(organizationId),
  ]);
  return rows
    .filter((r) => !projectId || appliesToProject(r.project_id, scopes.get(r.id), projectId))
    .map((r) => ({
      id: r.id,
      title: r.title,
      state: r.state,
      security: r.category === 'security',
      pack: classifySource(r) === 'pack',
      techniques: [...(r.mitre_techniques ?? []), ...techniqueIdsFromTags(r.tags)],
    }));
}

/** The rules of each control with the status of their tag, dismissed ones left out. */
async function loadTags(query: ReportQuery, rules: Awaited<ReturnType<typeof loadRules>>) {
  const stored = await db
    .selectFrom('sigma_rule_compliance_tags')
    .select(['sigma_rule_id', 'control', 'status', 'origin'])
    .where('organization_id', '=', query.organizationId)
    .where('framework', '=', query.framework)
    .execute();
  const decided = new Map(stored.map((t) => [`${t.sigma_rule_id} ${t.control}`, t]));

  const byControl = new Map<string, ComplianceRule[]>(CONTROLS[query.framework].map((c) => [c.id, []]));
  for (const rule of rules) {
    const proposals = new Set(rule.security ? proposedControls(query.framework, rule.techniques) : []);
    for (const [controlId, list] of byControl) {
      const row = decided.get(`${rule.id} ${controlId}`);
      if (!row && !proposals.has(controlId)) continue;
      const status = row?.status ?? (rule.pack ? 'confirmed' : 'proposed');
      if (status === 'dismissed') continue;
      list.push({
        ruleId: rule.id,
        title: rule.title,
        state: rule.state,
        status,
        origin: (row?.origin as ComplianceRule['origin']) ?? (rule.pack ? 'pack' : 'technique'),
      });
    }
  }
  return byControl;
}

interface RuleEvidence {
  detections: number;
  incidents: string[];
}

/** Detections and incidents of each rule in the period. */
async function loadEvidence(query: ReportQuery, ruleIds: string[]) {
  const evidence = new Map<string, RuleEvidence>();
  const incidents = new Map<
    string,
    { falsePositive: boolean; closed: boolean; secondsToClose: number | null }
  >();
  if (ruleIds.length === 0) return { evidence, incidents };

  // What rules in test find is in a table of its own, so it cannot get here.
  let detections = db
    .selectFrom('detection_events')
    .leftJoin('incidents', (join) =>
      join
        .onRef('incidents.id', '=', 'detection_events.incident_id')
        .onRef('incidents.organization_id', '=', 'detection_events.organization_id')
    )
    .select([
      'sigma_rule_id',
      sql<number>`count(*) FILTER (WHERE incidents.status IS DISTINCT FROM 'false_positive')::int`.as('count'),
      sql<string[] | null>`array_agg(DISTINCT incident_id) FILTER (WHERE incident_id IS NOT NULL)`.as('incidents'),
    ])
    .where('detection_events.organization_id', '=', query.organizationId)
    .where('time', '>=', query.from)
    .where('time', '<=', query.to)
    .where('sigma_rule_id', '=', sql<string>`ANY(${ruleIds}::uuid[])`);
  if (query.projectId) detections = detections.where('detection_events.project_id', '=', query.projectId);

  for (const row of await detections.groupBy('sigma_rule_id').execute()) {
    evidence.set(row.sigma_rule_id!, { detections: row.count, incidents: row.incidents ?? [] });
  }

  const ids = [...new Set([...evidence.values()].flatMap((e) => e.incidents))];
  if (ids.length > 0) {
    const rows = await db
      .selectFrom('incidents')
      .select(['id', 'status', 'created_at', 'resolved_at'])
      .where('organization_id', '=', query.organizationId)
      .where('id', '=', sql<string>`ANY(${ids}::uuid[])`)
      .execute();
    for (const row of rows) {
      const closed = row.status === 'resolved';
      incidents.set(row.id, {
        falsePositive: row.status === 'false_positive',
        closed,
        secondsToClose:
          closed && row.resolved_at
            ? (new Date(row.resolved_at).getTime() - new Date(row.created_at).getTime()) / 1000
            : null,
      });
    }
  }
  return { evidence, incidents };
}

export async function getComplianceReport(query: ReportQuery): Promise<ComplianceReport> {
  const rules = await loadRules(query.organizationId, query.projectId);
  const [byControl, organization, project] = await Promise.all([
    loadTags(query, rules),
    db
      .selectFrom('organizations')
      .select(['name', 'retention_days', 'audit_retention_days'])
      .where('id', '=', query.organizationId)
      .executeTakeFirstOrThrow(),
    query.projectId
      ? db
          .selectFrom('projects')
          .select('name')
          .where('id', '=', query.projectId)
          .where('organization_id', '=', query.organizationId)
          .executeTakeFirst()
      : undefined,
  ]);
  const kept = new Date(Date.now() - DETECTION_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const evidenceFrom = query.from > kept ? query.from : kept;
  const confirmed = new Set(
    [...byControl.values()].flatMap((list) => list.filter((r) => r.status === 'confirmed').map((r) => r.ruleId))
  );
  const { evidence, incidents } = await loadEvidence(query, [...confirmed]);

  const controls: ComplianceControl[] = CONTROLS[query.framework].map((mapping) => {
    const list = byControl.get(mapping.id)!;
    let detections = 0;
    const own = new Set<string>();
    for (const rule of list) {
      if (rule.status !== 'confirmed') continue;
      const found = evidence.get(rule.ruleId);
      detections += found?.detections ?? 0;
      for (const id of found?.incidents ?? []) if (incidents.has(id)) own.add(id);
    }
    const all = [...own].map((id) => incidents.get(id)!);
    const states = all.filter((s) => !s.falsePositive);
    const times = states.map((s) => s.secondsToClose).filter((s): s is number => s !== null);
    return {
      id: mapping.id,
      description: mapping.description,
      rules: list,
      detections,
      incidentsOpen: states.filter((s) => !s.closed).length,
      incidentsClosed: states.filter((s) => s.closed).length,
      incidentsFalsePositive: all.length - states.length,
      meanSecondsToClose: times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null,
    };
  });

  return {
    framework: query.framework,
    name: COMPLIANCE_FRAMEWORKS.find((f) => f.id === query.framework)!.name,
    disclaimer: COMPLIANCE_DISCLAIMER,
    controls,
    rules: rules.map((r) => ({ id: r.id, title: r.title })),
    from: query.from.toISOString(),
    to: query.to.toISOString(),
    evidenceFrom: evidenceFrom.toISOString(),
    organizationName: organization.name,
    projectName: project?.name ?? null,
    logRetentionDays: organization.retention_days,
    auditRetentionDays: organization.audit_retention_days,
  };
}

const CSV_HEADER = [
  'control',
  'description',
  'rule',
  'rule state',
  'tag',
  'control detections',
  'control open incidents',
  'control closed incidents',
  'control mean hours to close',
  'control false positives',
];

/** One line per control and rule; the disclaimer opens the file. */
export function reportCsv(report: ComplianceReport): string {
  const line = (cells: string[]) => cells.map(csvCell).join(',');
  const lines = [
    line([report.disclaimer]),
    line([`${report.name}, ${report.from} to ${report.to}`]),
    line([`Organization: ${report.organizationName}`]),
    line([`Project: ${report.projectName ?? 'All projects'}`]),
    line([
      `Evidence from ${report.evidenceFrom}. Detections are kept ${DETECTION_RETENTION_DAYS} days.`,
    ]),
    line([
      `Logs kept ${report.logRetentionDays} days. Audit log on, ${
        report.auditRetentionDays ? `kept ${report.auditRetentionDays} days` : 'not cut by age'
      }.`,
    ]),
    line(CSV_HEADER),
  ];
  for (const c of report.controls) {
    const totals = [
      String(c.detections),
      String(c.incidentsOpen),
      String(c.incidentsClosed),
      c.meanSecondsToClose === null ? '' : (c.meanSecondsToClose / 3600).toFixed(1),
      String(c.incidentsFalsePositive),
    ];
    // Totals are of the control: written once, so that a sum stays right.
    for (const [i, rule] of (c.rules.length ? c.rules : [null]).entries()) {
      lines.push(
        line([
          c.id,
          c.description,
          rule?.title ?? '',
          rule?.state ?? '',
          rule?.status ?? '',
          ...(i === 0 ? totals : totals.map(() => '')),
        ])
      );
    }
  }
  return lines.join('\r\n') + '\r\n';
}

export interface TagDecision {
  ruleId: string;
  control: string;
  status: 'confirmed' | 'dismissed';
}

/** Confirm, dismiss or add tags, many at once. */
export async function decideTags(
  organizationId: string,
  framework: ComplianceFrameworkId,
  decisions: TagDecision[],
  userId: string
): Promise<void> {
  if (decisions.some((d) => !findControl(framework, d.control))) {
    throw new ComplianceError('Unknown control');
  }
  const unique = new Map(decisions.map((d) => [`${d.ruleId} ${d.control}`, d]));
  const ruleIds = [...new Set(decisions.map((d) => d.ruleId))];

  const rules = await db
    .selectFrom('sigma_rules')
    .select(['id', 'sigma_id', 'sigmahq_path', 'mitre_techniques', 'tags'])
    .where('organization_id', '=', organizationId)
    .where('id', '=', sql<string>`ANY(${ruleIds}::uuid[])`)
    .execute();
  if (rules.length !== ruleIds.length) throw new ComplianceError('Sigma rule not found', 404);
  const byId = new Map(rules.map((r) => [r.id, r]));

  const now = new Date();
  await db
    .insertInto('sigma_rule_compliance_tags')
    .values(
      [...unique.values()].map((d) => {
        const rule = byId.get(d.ruleId)!;
        const techniques = [...(rule.mitre_techniques ?? []), ...techniqueIdsFromTags(rule.tags)];
        const origin = !proposedControls(framework, techniques).includes(d.control)
          ? 'manual'
          : classifySource(rule) === 'pack'
            ? 'pack'
            : 'technique';
        return {
          sigma_rule_id: d.ruleId,
          organization_id: organizationId,
          framework,
          control: d.control,
          status: d.status,
          origin,
          decided_by: userId,
          decided_at: now,
        };
      })
    )
    .onConflict((oc) =>
      oc.columns(['sigma_rule_id', 'framework', 'control']).doUpdateSet((eb) => ({
        status: eb.ref('excluded.status'),
        decided_by: userId,
        decided_at: now,
      }))
    )
    .execute();
}
