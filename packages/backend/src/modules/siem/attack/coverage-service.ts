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
import { computeCoverage, type CoverageRule, type DetectionGroup } from './coverage.js';

export interface CoverageQuery {
  organizationId: string;
  projectId?: string;
  from: Date;
  to: Date;
  platforms?: string[];
  includePreAttack?: boolean;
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
        'enabled',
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
        state: row.enabled ? ('production' as const) : ('off' as const),
        supported: row.conversion_status !== 'failed' && row.support_problems === null,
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
    .select(['mitre_techniques', sql<number>`count(*)::int`.as('count')])
    .where('organization_id', '=', query.organizationId)
    .where('category', '=', 'security')
    .where('time', '>=', query.from)
    .where('time', '<=', query.to)
    .where('mitre_techniques', 'is not', null);
  if (query.projectId) detections = detections.where('project_id', '=', query.projectId);

  const rows = await detections.groupBy('mitre_techniques').execute();
  return rows.map((r) => ({ techniques: r.mitre_techniques ?? [], count: r.count }));
}

export async function getCoverage(query: CoverageQuery): Promise<CoverageResponse> {
  const [rules, detections] = await Promise.all([loadRules(query), loadDetections(query)]);
  const result = computeCoverage({
    rules,
    detections,
    platforms: query.platforms,
    includePreAttack: query.includePreAttack,
  });
  return {
    ...result,
    rules: rules.map(({ techniques: _techniques, ...info }) => info),
    from: query.from.toISOString(),
    to: query.to.toISOString(),
  };
}
