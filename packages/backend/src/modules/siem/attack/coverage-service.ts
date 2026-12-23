/**
 * The ATT&CK coverage of one organization, or of one of its projects. Every
 * query carries the organization id.
 */

import { sql } from 'kysely';
import {
  LOG_LEVELS,
  techniqueIdsFromTags,
  type CoverageResponse,
  type CoverageRuleInfo,
} from '@logtide/shared';
import { db } from '../../../database/connection.js';
import { appliesToProject, loadRuleScopes } from '../../sigma/override-scope.js';
import { readinessByRule } from '../../sigma/logsource/readiness.js';
import { ignoresCount } from '../../sigma/rule-upgrade.js';
import { isExceptionActive } from '../../sigma/exceptions.js';
import { computeCoverage, type CoverageRule, type DetectionGroup } from './coverage.js';
import { getAttackScope, platformsInScope } from './scope.js';

export interface CoverageQuery {
  organizationId: string;
  projectId?: string;
  from: Date;
  to: Date;
}

interface Exceptions {
  activeExceptions: number;
  suppressed: number;
  muted: boolean;
}

/** True when every log meets the condition: all a log surely has is its level. */
export function meetsEveryLog(condition: { field: string; operator: string; values: string[] }): boolean {
  if (condition.field !== 'level' || condition.operator !== 'in') return false;
  const values = new Set(condition.values.map((v) => v.toLowerCase()));
  return LOG_LEVELS.every((level) => values.has(level));
}

/** The active exceptions of each rule. */
async function loadExceptions(organizationId: string): Promise<Map<string, Exceptions>> {
  const rows = await db
    .selectFrom('sigma_rule_exceptions')
    .select(['sigma_rule_id', 'conditions', 'expires_at', 'hit_count'])
    .where('organization_id', '=', organizationId)
    // Exceptions of detectors and external rules say nothing about these rules.
    .where('sigma_rule_id', 'is not', null)
    .$narrowType<{ sigma_rule_id: string }>()
    .execute();
  const result = new Map<string, Exceptions>();
  const now = new Date();
  for (const row of rows) {
    const expiresAt = row.expires_at ? new Date(row.expires_at) : null;
    if (!isExceptionActive({ expiresAt }, now)) continue;
    const entry = result.get(row.sigma_rule_id) ?? { activeExceptions: 0, suppressed: 0, muted: false };
    entry.activeExceptions++;
    entry.suppressed += Number(row.hit_count);
    entry.muted ||= !expiresAt && row.conditions.length > 0 && row.conditions.every(meetsEveryLog);
    result.set(row.sigma_rule_id, entry);
  }
  return result;
}

/** The security rules of the organization that name a technique. */
async function loadRules(query: CoverageQuery): Promise<Array<CoverageRule & CoverageRuleInfo>> {
  const { organizationId, projectId } = query;
  const [rows, scopes, readiness, exceptions, liveProjects] = await Promise.all([
    db
      .selectFrom('sigma_rules')
      .select([
        'id',
        'title',
        'level',
        'project_id',
        'state',
        'conversion_status',
        'support_problems',
        'mitre_techniques',
        'tags',
      ])
      .where('organization_id', '=', organizationId)
      // Reliability and database rules are not detections of an attack.
      .where('category', '=', 'security')
      .orderBy('title')
      .execute(),
    loadRuleScopes(organizationId),
    readinessByRule(organizationId, { projectId }),
    loadExceptions(organizationId),
    db
      .selectFrom('projects')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .execute(),
  ]);
  const live = new Set(liveProjects.map((p) => p.id));
  // A rule bound only to deleted projects watches nothing.
  const orphaned = (ruleProject: string | null, scope: string[] | undefined) =>
    scope ? !scope.some((id) => live.has(id)) : ruleProject !== null && !live.has(ruleProject);

  return rows.flatMap((row) => {
    if (projectId && !appliesToProject(row.project_id, scopes.get(row.id), projectId)) return [];
    if (orphaned(row.project_id, scopes.get(row.id))) return [];
    const techniques = [...new Set([...(row.mitre_techniques ?? []), ...techniqueIdsFromTags(row.tags)])];
    if (techniques.length === 0) return [];
    const match = readiness.get(row.id);
    return [
      {
        id: row.id,
        title: row.title,
        level: row.level,
        state: row.state,
        // One that ignores its count still runs, and finds what it names.
        supported: row.support_problems === null ? row.conversion_status !== 'failed' : ignoresCount(row.support_problems),
        readiness: match?.state ?? null,
        missing: match?.missing ?? [],
        matchingProjects: match?.state === 'can_match' ? match.projects : 0,
        projects: match?.totalProjects ?? 0,
        ...(exceptions.get(row.id) ?? { activeExceptions: 0, suppressed: 0, muted: false }),
        techniques,
      },
    ];
  });
}

async function loadDetections(query: CoverageQuery): Promise<DetectionGroup[]> {
  let detections = db
    .selectFrom('detection_events')
    .select([
      'mitre_techniques',
      sql<boolean>`external_rule_id IS NOT NULL`.as('external'),
      sql<number>`count(*)::int`.as('count'),
    ])
    .where('organization_id', '=', query.organizationId)
    .where('category', '=', 'security')
    .where('time', '>=', query.from)
    .where('time', '<=', query.to)
    .where('mitre_techniques', 'is not', null);
  if (query.projectId) detections = detections.where('project_id', '=', query.projectId);

  const rows = await detections.groupBy(['mitre_techniques', sql`external_rule_id IS NOT NULL`]).execute();
  return rows.map((r) => ({ techniques: r.mitre_techniques ?? [], count: r.count, external: r.external }));
}

export async function getCoverage(query: CoverageQuery): Promise<CoverageResponse> {
  const [rules, detections, scope] = await Promise.all([
    loadRules(query),
    loadDetections(query),
    getAttackScope(query.organizationId),
  ]);
  const result = computeCoverage({
    rules,
    detections,
    platforms: platformsInScope(scope),
    includePreAttack: scope.includePreAttack,
  });
  return {
    ...result,
    scope,
    rules: rules.map(({ techniques: _techniques, ...info }) => info),
    from: query.from.toISOString(),
    to: query.to.toISOString(),
  };
}
