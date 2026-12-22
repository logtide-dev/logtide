/**
 * What happens to the data points of an OTLP export once decoded, whatever the
 * transport: HTTP and gRPC call this and only differ in how they answer.
 */
import { context } from '@logtide/shared/context';
import { transformOtlpToMetrics, type OtlpExportMetricsRequest } from './metric-transformer.js';
import { metricsService } from '../metrics/service.js';
import { assertOrganizationActive, assertWithinUsageQuota } from '../../capabilities/index.js';
import { asIngestError } from '../ingestion/storage-write.js';

export interface OtlpMetricsOutcome {
  rejected: number;
  errorMessage: string;
}

export async function ingestOtlpMetrics(
  request: OtlpExportMetricsRequest,
  projectId: string,
  organizationId: string
): Promise<OtlpMetricsOutcome> {
  const records = transformOtlpToMetrics(request);

  if (records.length === 0) return { rejected: 0, errorMessage: '' };

  // Capability: hard-block metrics ingestion when over the datapoint quota
  // (metrics only; logs and spans have their own quotas) or over the
  // combined telemetry byte quota (shared by logs, traces and metrics).
  const { rejected } = await context.runAsSystem('otlp:metric-ingest', async () => {
    return context.with({ organizationId }, async () => {
      await assertOrganizationActive(organizationId);
      await assertWithinUsageQuota('metrics.max_datapoints_monthly');
      await assertWithinUsageQuota('telemetry.max_bytes_monthly');
      return metricsService.ingestMetrics(records, projectId, organizationId);
    });
  }).catch((err: unknown) => {
    throw asIngestError(err);
  });

  return {
    rejected,
    errorMessage: rejected > 0 ? `${rejected} data ${rejected === 1 ? 'point' : 'points'} not stored` : '',
  };
}
