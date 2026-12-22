import { isDeepStrictEqual } from 'node:util';
import type { LogInput } from '@logtide/shared';
import { reservoir } from '../../database/reservoir.js';
import { piiMaskingService } from '../pii-masking/service.js';
import { queryService } from '../query/service.js';
import { maskExtractedBatch } from './mask-extracted.js';
import { PipelineExecutor } from './pipeline-executor.js';
import type { LogForPipeline, PipelineStep, StepFailure } from './types.js';

/** How far back the preview looks for logs. */
export const PREVIEW_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const NOT_SHOWN = 'This log could not be masked, so it is not shown.';

export interface PreviewRowsInput {
  organizationId: string;
  projectId: string;
  steps: PipelineStep[];
  limit: number;
}

export interface PreviewRow {
  id: string;
  time: string;
  message: string;
  added: Record<string, unknown>;
  changed: Record<string, { before: unknown; after: unknown }>;
  errors: Array<{ stepIndex: number; error: string }>;
}

export interface PreviewRowsResult {
  rows: PreviewRow[];
  steps: Array<{ stepIndex: number; type: string; matchedRows: number; reason?: StepFailure['reason'] }>;
}

/**
 * What a pipeline would do to the latest logs of a project, on the same path as
 * ingestion: steps, then the current masking rules on the log and on the
 * extracted fields. Stores nothing and counts nothing.
 */
export async function previewRows({
  organizationId,
  projectId,
  steps,
  limit,
}: PreviewRowsInput): Promise<PreviewRowsResult> {
  const logs = await latestLogs(projectId, limit);
  const batch = await PipelineExecutor.executeBatch(logs, steps, { organizationId });
  const ruleSet = await piiMaskingService.getRuleSet(organizationId, projectId);

  const masking = piiMaskingService.startRun(organizationId, { forReader: true });
  // Masking works in place: it gets a copy, the pipeline's input stays as the raw one.
  const masked = logs.map((log) => ({ message: log.message, metadata: structuredClone(log.metadata) }));
  const rejected = new Set(
    await piiMaskingService.maskLogBatch(masked as unknown as LogInput[], organizationId, projectId, ruleSet, masking)
  );
  const { fields, failures } = await maskExtractedBatch({
    batch,
    logs: logs.map((raw, i) => ({ raw, masked: rejected.has(i) ? null : masked[i] })),
    ruleSet,
    masking,
  });

  const rows = logs.map((log, i): PreviewRow => {
    const row = { id: log.id, time: log.time.toISOString() };
    if (rejected.has(i)) return { ...row, message: NOT_SHOWN, added: {}, changed: {}, errors: [] };
    return {
      ...row,
      message: masked[i].message,
      ...difference(masked[i].metadata ?? {}, fields[i]),
      errors: batch.logs[i].steps.flatMap(({ error }, stepIndex) => (error ? [{ stepIndex, error }] : [])),
    };
  });

  const allFailures = [...batch.failures, ...failures];
  return {
    rows,
    steps: steps.map((step, stepIndex) => {
      const matchedRows = batch.logs.filter(
        (log, i) => !rejected.has(i) && Object.keys(log.steps[stepIndex].extracted).length > 0
      ).length;
      const reason = allFailures.find((f) => f.stepIndex === stepIndex)?.reason;
      return { stepIndex, type: step.type, matchedRows, ...(reason && { reason }) };
    }),
  };
}

/** Newest first. The filter goes through the query hooks like every read of logs. */
async function latestLogs(projectId: string, limit: number): Promise<LogForPipeline[]> {
  const to = new Date();
  const { filter } = await queryService.prepare({ projectId, from: new Date(to.getTime() - PREVIEW_WINDOW_MS), to });
  const { logs } = await reservoir.query({ ...filter, limit, sortOrder: 'desc' });
  return logs.map((log) => ({
    id: log.id,
    time: new Date(log.time),
    message: log.message,
    metadata: log.metadata ?? null,
  }));
}

/** The fields the log does not have yet, and the ones that would get another value. */
function difference(
  metadata: Record<string, unknown>,
  fields: Record<string, unknown>
): Pick<PreviewRow, 'added' | 'changed'> {
  const added: Array<[string, unknown]> = [];
  const changed: Array<[string, PreviewRow['changed'][string]]> = [];
  for (const [key, value] of Object.entries(fields)) {
    // Compared and shown as it would be read back from the database.
    const after: unknown = JSON.parse(JSON.stringify(value));
    if (!Object.hasOwn(metadata, key)) added.push([key, after]);
    else if (!isDeepStrictEqual(metadata[key], after)) changed.push([key, { before: metadata[key], after }]);
  }
  // fromEntries: a field called __proto__ stays a field.
  return { added: Object.fromEntries(added), changed: Object.fromEntries(changed) };
}
