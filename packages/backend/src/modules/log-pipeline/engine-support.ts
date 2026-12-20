import type { EngineType } from '@logtide/reservoir';

/**
 * Pipelines write extracted fields with an UPDATE on the Postgres `logs`
 * table, and the reservoir has no metadata update path yet. On ClickHouse and
 * MongoDB the job would find nothing to update, so it is not enqueued there.
 */
export function pipelinesSupportedOnEngine(engine: EngineType): boolean {
  return engine === 'timescale';
}
