/**
 * "Can it match", per rule and project: computed in the background, one
 * project at a time, from what service-facts.ts knows of each service. No step
 * reads all the logs, and no service holds up the others.
 */

import { sql } from 'kysely';
import { SIGMA_READINESS_STATES } from '@logtide/shared';
import { db } from '../../../database/connection.js';
import { isStale } from '../rule-upgrade.js';
import { canRun, storedRuleSupport } from '../support-state.js';
import { ignoresCount, withoutCount } from '../rule-upgrade.js';
import { loadRuleScopes, appliesToProject } from '../override-scope.js';
import { createResolver } from './resolver.js';
import { loadAliasRows, loadMappingRows } from './mapping-service.js';
import { requiredBranches } from './requirements.js';
import { evaluatePrepared, prepareService, type Gaps, type ReadinessRule, type ReadinessState } from './readiness-state.js';
import { refreshServiceFacts, retryAfter, type RefreshOptions } from './service-facts.js';

export type RuleReadiness = {
  ruleId: string;
  projectId: string;
  state: ReadinessState;
  missing: string[];
  checkedAt: Date;
};

/**
 * Time a project may take at once to read its services. What is left goes on
 * at a later run, after the other projects had their turn.
 */
export const PROJECT_BUDGET_MS = 60_000;
const RULE_CHUNK = 500;

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Compute and store the state of every rule that runs in one project. A rule
 * that depends on a service not read yet, or that cannot be read, is
 * `unknown`; the project comes back for what is missing.
 */
export async function computeProjectReadiness(
  organizationId: string,
  projectId: string,
  startedAt: Date = new Date(),
  options: Partial<Pick<RefreshOptions, 'shouldStop' | 'logs'>> & { budgetMs?: number } = {}
): Promise<number> {
  const { budgetMs = PROJECT_BUDGET_MS, ...rest } = options;
  const resolver = createResolver(
    await loadMappingRows(organizationId, projectId),
    await loadAliasRows(organizationId, projectId)
  );

  const services = await refreshServiceFacts({ ...rest, organizationId, projectId, deadline: Date.now() + budgetMs });
  const prepared = services.known.map((facts) => prepareService(facts, resolver));
  const gaps: Gaps = {
    unread: services.unknown.map((service) => ({ service, context: resolver(service)?.full })),
    unlisted: !services.complete,
  };

  const scopes = await loadRuleScopes(organizationId);
  const ids = (
    await db
      .selectFrom('sigma_rules')
      .select(['id', 'project_id'])
      .where('organization_id', '=', organizationId)
      .orderBy('id')
      .execute()
  )
    .filter((r) => appliesToProject(r.project_id, scopes.get(r.id), projectId))
    .map((r) => r.id);

  for (let i = 0; i < ids.length; i += RULE_CHUNK) {
    const rows = await db
      .selectFrom('sigma_rules')
      .select(['id', 'sigma_id', 'sigmahq_path', 'logsource', 'detection', 'raw_yaml', 'conversion_status', 'support_version', 'support_problems'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', sql<string>`ANY(${ids.slice(i, i + RULE_CHUNK)}::uuid[])`)
      .execute();

    const results = [];
    for (const row of rows) {
      let result: { state: ReadinessState; missing: string[] };
      try {
        const support = isStale(row) ? storedRuleSupport(row) : null;
        const problems = support ? support.problems : row.support_problems;
        const rule: ReadinessRule = {
          supported: support ? canRun(support) : !problems?.length || ignoresCount(problems),
          logsource: row.logsource,
          detection: ignoresCount(problems) ? withoutCount(row.detection) : row.detection,
        };
        let branches: string[][] | undefined;
        result = evaluatePrepared(rule, prepared, () => (branches ??= requiredBranches(rule.detection)), gaps);
      } catch (error) {
        console.error('[SigmaReadiness] Could not read rule %s:', row.id, error);
        result = { state: 'not_supported', missing: [] };
      }
      results.push({
        sigma_rule_id: row.id,
        project_id: projectId,
        organization_id: organizationId,
        state: result.state,
        missing: result.missing,
        checked_at: startedAt,
      });
    }
    if (results.length > 0) {
      await db
        .insertInto('sigma_rule_readiness')
        .values(results)
        .onConflict((oc) =>
          oc.columns(['sigma_rule_id', 'project_id']).doUpdateSet((eb) => ({
            state: eb.ref('excluded.state'),
            missing: eb.ref('excluded.missing'),
            checked_at: eb.ref('excluded.checked_at'),
          }))
        )
        .execute();
    }
    await yieldToLoop();
  }

  // Rules that no longer run in this project.
  await db
    .deleteFrom('sigma_rule_readiness')
    .where('organization_id', '=', organizationId)
    .where('project_id', '=', projectId)
    .where('checked_at', '<', startedAt)
    .execute();
  await db
    .insertInto('sigma_readiness_state')
    .values({ project_id: projectId, organization_id: organizationId, checked_at: startedAt, resume_at: services.resumeAt })
    .onConflict((oc) =>
      oc.column('project_id').doUpdateSet({ checked_at: startedAt, claimed_at: null, resume_at: services.resumeAt, failures: 0 })
    )
    .execute();
  return ids.length;
}

/** The services could not be listed: the claim ends, and the wait grows each time. */
async function releaseFailed(projectId: string, organizationId: string): Promise<void> {
  const row = await db
    .updateTable('sigma_readiness_state')
    .set({ claimed_at: null, failures: sql<number>`failures + 1` })
    .where('project_id', '=', projectId)
    .where('organization_id', '=', organizationId)
    .returning('failures')
    .executeTakeFirst();
  if (!row) return;
  await db
    .updateTable('sigma_readiness_state')
    .set({ resume_at: new Date(Date.now() + retryAfter(row.failures)) })
    .where('project_id', '=', projectId)
    .where('organization_id', '=', organizationId)
    .execute();
}

/** Take the project that has waited longest, so that no other worker does. */
async function claimDueProject(): Promise<{ projectId: string; organizationId: string; startedAt: Date } | null> {
  const result = await sql<{ project_id: string; organization_id: string; claimed_at: Date }>`
    WITH due AS (
      SELECT p.id, p.organization_id
      FROM projects p
      JOIN organizations o ON o.id = p.organization_id AND o.deleted_at IS NULL
      LEFT JOIN sigma_readiness_state s ON s.project_id = p.id
      WHERE p.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM sigma_rules r WHERE r.organization_id = p.organization_id)
        AND (s.claimed_at IS NULL OR s.claimed_at < clock_timestamp() - interval '30 minutes')
        -- After a failure nothing but its own time brings it back.
        AND (COALESCE(s.failures, 0) = 0 OR s.resume_at <= clock_timestamp())
        AND (
          s.checked_at IS NULL
          OR s.resume_at <= clock_timestamp()
          OR s.checked_at < clock_timestamp() - interval '24 hours'
          OR s.requested_at > s.checked_at
          OR (s.checked_at < clock_timestamp() - interval '5 minutes'
              AND EXISTS (SELECT 1 FROM sigma_rules r
                          WHERE r.organization_id = p.organization_id AND r.updated_at > s.checked_at))
        )
      ORDER BY s.checked_at ASC NULLS FIRST, p.id
      LIMIT 1
    )
    INSERT INTO sigma_readiness_state (project_id, organization_id, claimed_at)
    SELECT id, organization_id, clock_timestamp() FROM due
    ON CONFLICT (project_id) DO UPDATE SET claimed_at = excluded.claimed_at
      WHERE sigma_readiness_state.claimed_at IS NULL
         OR sigma_readiness_state.claimed_at < clock_timestamp() - interval '30 minutes'
    RETURNING project_id, organization_id, claimed_at
  `.execute(db);
  const row = result.rows[0];
  return row ? { projectId: row.project_id, organizationId: row.organization_id, startedAt: new Date(row.claimed_at) } : null;
}

/**
 * Compute the projects that are due: never computed, older than a day, or
 * whose rules or mappings changed. A project that fails is tried again later.
 */
export async function runDueReadiness(
  options: { maxProjects?: number; pauseMs?: number; budgetMs?: number; shouldStop?: () => boolean } = {}
): Promise<number> {
  const { maxProjects = 50, pauseMs = 200, budgetMs = PROJECT_BUDGET_MS, shouldStop = () => false } = options;
  let computed = 0;
  while (computed < maxProjects && !shouldStop()) {
    const due = await claimDueProject();
    if (!due) break;
    try {
      await computeProjectReadiness(due.organizationId, due.projectId, due.startedAt, { shouldStop, budgetMs });
    } catch (error) {
      console.error('[SigmaReadiness] Project %s failed, tried again later:', due.projectId, error);
      await releaseFailed(due.projectId, due.organizationId).catch(() => undefined);
    }
    computed++;
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  return computed;
}

/** Every stored state of one project, for views that look at one project. */
export async function readinessForProject(organizationId: string, projectId: string): Promise<RuleReadiness[]> {
  const rows = await db
    .selectFrom('sigma_rule_readiness')
    .select(['sigma_rule_id', 'project_id', 'state', 'missing', 'checked_at'])
    .where('organization_id', '=', organizationId)
    .where('project_id', '=', projectId)
    .execute();
  return rows.map((r) => ({
    ruleId: r.sigma_rule_id,
    projectId: r.project_id,
    state: r.state,
    missing: r.missing,
    checkedAt: new Date(r.checked_at),
  }));
}

export interface RuleReadinessSummary {
  /** The best state over the projects asked about. */
  state: ReadinessState;
  /** Fields missing, for missing_fields. */
  missing: string[];
  /** Projects in that state, out of the ones computed. */
  projects: number;
  totalProjects: number;
  /** The oldest computation used. */
  checkedAt: string;
}

/** The best state of each rule; with a project, that project's. */
export async function readinessByRule(
  organizationId: string,
  options: { projectId?: string; ruleIds?: string[] } = {}
): Promise<Map<string, RuleReadinessSummary>> {
  const result = new Map<string, RuleReadinessSummary>();
  if (options.ruleIds && options.ruleIds.length === 0) return result;
  let query = db
    .selectFrom('sigma_rule_readiness')
    .select(['sigma_rule_id', 'state', 'missing', 'checked_at'])
    .where('organization_id', '=', organizationId)
    // What was seen in a deleted project says nothing about today.
    .where('project_id', 'in', (eb) =>
      eb
        .selectFrom('projects')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('deleted_at', 'is', null)
    );
  if (options.projectId) query = query.where('project_id', '=', options.projectId);
  if (options.ruleIds) query = query.where('sigma_rule_id', '=', sql<string>`ANY(${options.ruleIds}::uuid[])`);

  for (const row of await query.execute()) {
    const checkedAt = new Date(row.checked_at).toISOString();
    const current = result.get(row.sigma_rule_id);
    if (!current) {
      result.set(row.sigma_rule_id, { state: row.state, missing: row.missing, projects: 1, totalProjects: 1, checkedAt });
      continue;
    }
    current.totalProjects++;
    if (checkedAt < current.checkedAt) current.checkedAt = checkedAt;
    const better = SIGMA_READINESS_STATES.indexOf(row.state) - SIGMA_READINESS_STATES.indexOf(current.state);
    if (better < 0) Object.assign(current, { state: row.state, missing: row.missing, projects: 1 });
    else if (better === 0) {
      current.projects++;
      if (row.missing.length < current.missing.length) current.missing = row.missing;
    }
  }
  return result;
}
