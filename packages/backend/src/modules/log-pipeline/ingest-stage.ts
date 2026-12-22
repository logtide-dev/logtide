import type { LogInput } from '@logtide/shared';
import { metering } from '../metering/index.js';
import type { CompiledRuleSet } from '../pii-masking/service.js';
import { maskExtractedBatch } from './mask-extracted.js';
import { PipelineExecutor } from './pipeline-executor.js';
import { pipelineService } from './service.js';
import type { BatchResult, ExtractedFields, LogForPipeline, StepFailure } from './types.js';

interface Scope {
  organizationId: string;
  projectId: string;
}

/** What the pipeline of a project got out of a batch, before masking. */
export interface PipelineRun {
  pipelineId: string;
  batch: BatchResult;
}

/**
 * Runs the active pipeline of the project over the logs as they were received.
 * Null when there is none. Never rejects: whatever goes wrong the logs are
 * stored, without the missing fields, and the failure is counted.
 */
export async function runPipeline(logs: LogInput[], scope: Scope): Promise<PipelineRun | null> {
  let pipelineId: string | null = null;
  try {
    const pipeline = await pipelineService.getForProject(scope.projectId, scope.organizationId);
    if (!pipeline || !pipeline.enabled || pipeline.steps.length === 0) return null;
    pipelineId = pipeline.id;
    const batch = await PipelineExecutor.executeBatch(logs.map(forPipeline), pipeline.steps, {
      organizationId: scope.organizationId,
      pipelineId,
    });
    recordFailures(batch.failures, pipelineId, scope);
    return { pipelineId, batch };
  } catch {
    recordFailures([{ stepIndex: null, reason: 'error', count: logs.length }], pipelineId, scope);
    return null;
  }
}

/**
 * The extracted fields as they can be stored, in the order of the batch. `raw`
 * is the log before masking, `masked` the same after it, null when it is
 * rejected. Never rejects: fields that cannot be masked are left out.
 */
export async function maskPipelineFields(
  run: PipelineRun,
  logs: Array<{ raw: LogInput; masked: LogInput | null }>,
  ruleSet: CompiledRuleSet,
  scope: Scope
): Promise<ExtractedFields[]> {
  try {
    const { fields, failures } = await maskExtractedBatch({
      batch: run.batch,
      logs: logs.map(({ raw, masked }) => ({
        raw: forPipeline(raw),
        masked: masked && { message: masked.message, metadata: masked.metadata },
      })),
      ruleSet,
    });
    recordFailures(failures, run.pipelineId, scope);
    return fields;
  } catch {
    recordFailures([{ stepIndex: null, reason: 'error', count: logs.length }], run.pipelineId, scope);
    return logs.map(() => ({}));
  }
}

function forPipeline(log: LogInput): LogForPipeline {
  return { id: '', time: new Date(log.time), message: log.message, metadata: log.metadata ?? null };
}

/** One event per step and reason. The message of a failure can quote the log: it stays out. */
function recordFailures(
  failures: Array<Pick<StepFailure, 'reason' | 'count'> & { stepIndex: number | null }>,
  pipelineId: string | null,
  { organizationId, projectId }: Scope
): void {
  for (const { stepIndex, reason, count } of failures) {
    metering.record({
      type: 'ingestion.pipeline_failed',
      quantity: count,
      organizationId,
      projectId,
      metadata: { pipelineId, stepIndex, reason },
    });
  }
}
