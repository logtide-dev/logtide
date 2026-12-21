import yaml from 'js-yaml';
import { sql } from 'kysely';
import { db } from '../../database/index.js';
import { stepSchema } from './step-schema.js';
import { z } from 'zod';
import type { Pipeline, CreatePipelineInput, UpdatePipelineInput, PipelineStep } from './types.js';

/** Logs a pipeline could not process, by reason: a log counts once per step that failed on it. */
export interface PipelineFailures {
  error: number;
  timeout: number;
  overload: number;
}

interface CacheEntry { pipeline: Pipeline | null; expiresAt: number }

export class PipelineService {
  private cache = new Map<string, CacheEntry>();
  // Processes do not tell each other about an edit: this is how late one learns of it.
  private cacheTTL = 60 * 1000;

  private mapRow(row: Record<string, unknown>): Pipeline {
    return {
      id: row.id as string,
      organizationId: row.organization_id as string,
      projectId: row.project_id as string | null,
      name: row.name as string,
      description: row.description as string | null,
      enabled: row.enabled as boolean,
      steps: (row.steps as PipelineStep[]) ?? [],
      createdAt: row.created_at as Date,
      updatedAt: row.updated_at as Date,
    };
  }

  async create(input: CreatePipelineInput): Promise<Pipeline> {
    const row = await db
      .insertInto('log_pipelines')
      .values({
        organization_id: input.organizationId,
        project_id: input.projectId ?? null,
        name: input.name,
        description: input.description ?? null,
        enabled: input.enabled ?? true,
        steps: JSON.stringify(input.steps) as unknown as Record<string, unknown>[],
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    this.invalidateCache(input.organizationId);
    return this.mapRow(row as unknown as Record<string, unknown>);
  }

  async update(id: string, organizationId: string, input: UpdatePipelineInput): Promise<Pipeline> {
    const updates: Record<string, unknown> = { updated_at: new Date() };
    if (input.name !== undefined) updates.name = input.name;
    if (input.description !== undefined) updates.description = input.description;
    if (input.enabled !== undefined) updates.enabled = input.enabled;
    if (input.steps !== undefined) updates.steps = JSON.stringify(input.steps);

    const row = await db
      .updateTable('log_pipelines')
      .set(updates)
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .returningAll()
      .executeTakeFirstOrThrow();
    this.invalidateCache(organizationId);
    return this.mapRow(row as unknown as Record<string, unknown>);
  }

  async delete(id: string, organizationId: string): Promise<void> {
    await db
      .deleteFrom('log_pipelines')
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .execute();
    this.invalidateCache(organizationId);
  }

  async listForOrg(organizationId: string): Promise<Pipeline[]> {
    const rows = await db
      .selectFrom('log_pipelines')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .orderBy('created_at', 'asc')
      .execute();
    return rows.map((r) => this.mapRow(r as unknown as Record<string, unknown>));
  }

  /** Failures of the last 24 hours, by pipeline id. */
  async failures24h(organizationId: string): Promise<Map<string, PipelineFailures>> {
    const pipelineId = sql<string | null>`metadata->>'pipelineId'`;
    const reason = sql<string | null>`metadata->>'reason'`;
    const rows = await db
      .selectFrom('metering_events')
      .select((eb) => [pipelineId.as('pipeline_id'), reason.as('reason'), eb.fn.sum<string>('quantity').as('total')])
      .where('organization_id', '=', organizationId)
      .where('type', '=', 'ingestion.pipeline_failed')
      .where('time', '>=', new Date(Date.now() - 24 * 60 * 60 * 1000))
      .groupBy([pipelineId, reason])
      .execute();

    const byPipeline = new Map<string, PipelineFailures>();
    for (const row of rows) {
      // Without a pipeline id the configuration itself could not be read.
      if (!row.pipeline_id || !(row.reason === 'error' || row.reason === 'timeout' || row.reason === 'overload')) continue;
      const counts = byPipeline.get(row.pipeline_id) ?? { error: 0, timeout: 0, overload: 0 };
      counts[row.reason] += Number(row.total);
      byPipeline.set(row.pipeline_id, counts);
    }
    return byPipeline;
  }

  async countForOrg(organizationId: string): Promise<number> {
    const row = await db
      .selectFrom('log_pipelines')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  /** True when a pipeline already exists for this exact org/project scope. */
  async existsForScope(organizationId: string, projectId: string | null): Promise<boolean> {
    const row = await db
      .selectFrom('log_pipelines')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where((eb) => (projectId ? eb('project_id', '=', projectId) : eb('project_id', 'is', null)))
      .executeTakeFirst();
    return !!row;
  }

  async getById(id: string, organizationId: string): Promise<Pipeline | null> {
    const row = await db
      .selectFrom('log_pipelines')
      .selectAll()
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
    return row ? this.mapRow(row as unknown as Record<string, unknown>) : null;
  }

  /** Used at ingestion, cached. Project pipeline takes priority over org-wide. */
  async getForProject(projectId: string, organizationId: string): Promise<Pipeline | null> {
    const cacheKey = `${organizationId}:${projectId}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) return cached.pipeline;

    // Project-specific first, then org-wide fallback
    const row = await db
      .selectFrom('log_pipelines')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('enabled', '=', true)
      .where((eb) =>
        eb.or([
          eb('project_id', '=', projectId),
          eb('project_id', 'is', null),
        ])
      )
      .orderBy(sql`project_id IS NULL`, 'asc') // false (not null = project-specific) sorts before true (null = org-wide)
      .executeTakeFirst();

    const pipeline = row ? this.mapRow(row as unknown as Record<string, unknown>) : null;
    this.cache.set(cacheKey, { pipeline, expiresAt: Date.now() + this.cacheTTL });
    return pipeline;
  }

  async importFromYaml(yamlText: string, organizationId: string, projectId: string | null): Promise<Pipeline> {
    let doc: unknown;
    try {
      doc = yaml.load(yamlText);
    } catch (e: unknown) {
      throw new Error(`Invalid YAML: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!doc || typeof doc !== 'object') throw new Error('YAML must be a mapping object');
    const docObj = doc as Record<string, unknown>;
    if (!docObj.name) throw new Error('Pipeline YAML must have a "name" field');
    if (!Array.isArray(docObj.steps)) throw new Error('Pipeline YAML must have a "steps" array');

    // Validate the steps with the same schema as the create route before touching anything.
    const parsedSteps = z.array(stepSchema).safeParse(docObj.steps);
    if (!parsedSteps.success) {
      const issue = parsedSteps.error.issues[0];
      const where = issue.path.length ? ` (steps.${issue.path.join('.')})` : '';
      throw new Error(`Invalid pipeline steps: ${issue.message}${where}`);
    }

    // Replace atomically: if the insert fails the existing pipeline is kept.
    const row = await db.transaction().execute(async (trx) => {
      await trx
        .deleteFrom('log_pipelines')
        .where('organization_id', '=', organizationId)
        .where((eb) =>
          projectId ? eb('project_id', '=', projectId) : eb('project_id', 'is', null)
        )
        .execute();

      return trx
        .insertInto('log_pipelines')
        .values({
          organization_id: organizationId,
          project_id: projectId,
          name: String(docObj.name),
          description: typeof docObj.description === 'string' ? docObj.description : null,
          enabled: typeof docObj.enabled === 'boolean' ? docObj.enabled : true,
          steps: JSON.stringify(parsedSteps.data) as unknown as Record<string, unknown>[],
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    });
    this.invalidateCache(organizationId);
    return this.mapRow(row as unknown as Record<string, unknown>);
  }

  invalidateCache(organizationId: string): void {
    for (const key of this.cache.keys()) {
      if (key.startsWith(organizationId + ':')) this.cache.delete(key);
    }
  }
}

export const pipelineService = new PipelineService();
