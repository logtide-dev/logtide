/**
 * The ATT&CK coverage of one organization, or of one of its projects. Every
 * query carries the organization id.
 */

import { sql } from 'kysely';
import {
  techniqueIdsFromTags,
  type CoverageResponse,
  type CoverageRuleInfo,
} from '@logtide/shared';
import { db } from '../../../database/connection.js';
import { appliesToProject, loadRuleScopes } from '../../sigma/override-scope.js';
import { readinessByRule } from '../../sigma/logsource/readiness.js';
import { ignoresCount } from '../../sigma/rule-upgrade.js';
import { computeCoverage, type CoverageRule, type DetectionGroup } from './coverage.js';
import { getAttackScope, platformsInScope } from './scope.js';

export interface CoverageQuery {
  organizationId: string;
  projectId?: string;
  from: Date;
  to: Date;
}

/** The security rules of the organization that name a technique. */
async function loadRules(query: CoverageQuery): Promise<Array<CoverageRule & CoverageRuleInfo>> {
  const { organizationId, projectId } = query;
  const [rows, scopes, readiness] = await Promise.all([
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
  ]);

  return rows.flatMap((row) => {
    if (projectId && !appliesToProject(row.project_id, scopes.get(row.id), projectId)) return [];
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
