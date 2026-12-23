/**
 * What happens to the logs of an OTLP export once decoded, whatever the
 * transport: HTTP and gRPC call this and only differ in how they answer.
 */
import { context } from '@logtide/shared/context';
import { ingestionService, type IngestResult } from '../ingestion/service.js';
import { transformOtlpToLogTide, type OtlpExportLogsRequest } from './transformer.js';

export interface OtlpLogsOutcome {
  rejected: number;
  errorMessage: string;
}

export async function ingestOtlpLogs(
  request: OtlpExportLogsRequest,
  projectId: string,
  organizationId: string
): Promise<OtlpLogsOutcome> {
  // Transform to LogTide format
  const logs = transformOtlpToLogTide(request);

  // Empty request is valid per OTLP spec
  if (logs.length === 0) return { rejected: 0, errorMessage: '' };

  // Ingest logs using existing service.
  // Wrap in org context so the ingestion service quota guard can read organizationId.
  // Convert TransformedLog to LogInput format
  const logInputs = logs.map((log) => ({
    time: log.time,
    service: log.service,
    level: log.level,
    message: log.message,
    metadata: log.metadata,
    trace_id: log.trace_id,
    span_id: log.span_id,
  }));

  let ingestResult: IngestResult = { received: 0, rejected: [] };
  await context.runAsSystem('otlp:log-ingest', async () => {
    await context.with({ organizationId }, async () => {
      ingestResult = await ingestionService.ingestLogs(logInputs, projectId);
    });
  });
  const reasons = [...new Set(ingestResult.rejected.map((r) => r.reason))];

  return { rejected: ingestResult.rejected.length, errorMessage: reasons.join(', ') };
}
