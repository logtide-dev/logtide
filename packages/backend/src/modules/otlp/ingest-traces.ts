/**
 * What happens to the spans of an OTLP export once decoded, whatever the
 * transport: HTTP and gRPC call this and only differ in how they answer.
 */
import { context } from '@logtide/shared/context';
import { transformOtlpToSpans, type OtlpExportTracesRequest } from './trace-transformer.js';
import { tracesService } from '../traces/service.js';
import type { IngestProject } from '../projects/trace-sampling.js';
import { assertOrganizationActive, assertWithinUsageQuota } from '../../capabilities/index.js';
import { asIngestError } from '../ingestion/storage-write.js';

/**
 * Success body of an export: spans dropped for invalid ids plus spans dropped
 * because PII masking failed and spans the storage did not take. errorMessage is present only when something was
 * rejected, built from the non-zero parts.
 */
export function buildPartialSuccess(
  invalidIds: number,
  maskingDropped: number,
  storageRejected = 0,
  /** How many of storageRejected are for an id that is taken. */
  idTaken = 0
): { partialSuccess: { rejectedSpans: number; errorMessage?: string } } {
  const rejectedSpans = invalidIds + maskingDropped + storageRejected;
  if (rejectedSpans === 0) return { partialSuccess: { rejectedSpans: 0 } };
  const parts: string[] = [];
  const spans = (n: number) => `${n} ${n === 1 ? 'span' : 'spans'}`;
  if (invalidIds > 0) parts.push(`${spans(invalidIds)} with invalid ids`);
  if (maskingDropped > 0) parts.push(`${spans(maskingDropped)} failed PII masking`);
  if (idTaken > 0) parts.push(`${spans(idTaken)} with the id and start time of a span of another project`);
  if (storageRejected > idTaken) parts.push(`${spans(storageRejected - idTaken)} not stored`);
  return { partialSuccess: { rejectedSpans, errorMessage: parts.join(', ') } };
}

export async function ingestOtlpTraces(
  request: OtlpExportTracesRequest,
  projectId: string,
  project: IngestProject
): Promise<ReturnType<typeof buildPartialSuccess>> {
  // Transform to LogTide format
  const { spans, traces, skipped } = transformOtlpToSpans(request);

  if (spans.length === 0) {
    // Empty request is valid per OTLP spec; report spans dropped for bad ids.
    return buildPartialSuccess(skipped, 0);
  }

  // Capability: hard-block span ingestion when over the tracing quota (#214)
  // or the combined telemetry byte quota.
  // Establish the org context so assertWithinUsageQuota can read it, then ingest.
  // The quotas are checked after sampling: a request with nothing left to
  // store uses none. Sampled out spans are accepted, so not reported below.
  const outcome = await context.runAsSystem('otlp:trace-ingest', async () => {
    return context.with({ organizationId: project.organizationId }, async () => {
      await assertOrganizationActive(project.organizationId);
      return tracesService.ingestSpans(spans, traces, projectId, project.organizationId, {
        traceSampleRate: project.traceSampleRate,
        beforeStore: async () => {
          await assertWithinUsageQuota('tracing.max_spans_monthly');
          await assertWithinUsageQuota('telemetry.max_bytes_monthly');
        },
      });
    });
  }).catch((err: unknown) => {
    throw asIngestError(err);
  });

  return buildPartialSuccess(skipped, outcome.maskingDropped, outcome.storageRejected, outcome.idTaken);
}
