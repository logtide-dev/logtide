/**
 * The three Export services: decode the protobuf message, hand it to the same
 * function the HTTP route calls, encode the response.
 */
import { createRequire } from 'module';
import * as grpc from '@grpc/grpc-js';
import { asIngestError } from '../../ingestion/storage-write.js';
import { getIngestProject } from '../../projects/trace-sampling.js';
import { decodeOtlpLogsProtobuf } from '../parser.js';
import { decodeOtlpTracesProtobuf } from '../trace-transformer.js';
import { decodeOtlpMetricsProtobuf } from '../metric-transformer.js';
import { ingestOtlpLogs } from '../ingest-logs.js';
import { ingestOtlpTraces } from '../ingest-traces.js';
import { ingestOtlpMetrics } from '../ingest-metrics.js';
import { findProjectOrganization } from '../project.js';
import { GrpcStatusError } from './status.js';
import type { OtlpGrpcDeps, OtlpGrpcIdentity } from './server.js';

const require = createRequire(import.meta.url);
const $root = require('@opentelemetry/otlp-transformer/build/esm/generated/root.js');
const collector = $root.opentelemetry.proto.collector;

interface Encoder {
  encode(message: object): { finish(): Uint8Array };
}

/** A full success leaves partial_success unset, as the specification asks. */
function respond(type: Encoder, partialSuccess: { errorMessage?: string }, rejected: number): Uint8Array {
  const complete = rejected === 0 && !partialSuccess.errorMessage;
  return type.encode(complete ? {} : { partialSuccess }).finish();
}

function decode<T>(decoder: (message: Buffer) => T, message: Buffer): T {
  try {
    return decoder(message);
  } catch (error) {
    throw new GrpcStatusError(grpc.status.INVALID_ARGUMENT, (error as Error).message);
  }
}

const projectGone = () => new GrpcStatusError(grpc.status.UNAUTHENTICATED, 'Unauthorized: Project not found');

async function organizationOf({ projectId }: OtlpGrpcIdentity): Promise<string> {
  const organizationId = await findProjectOrganization(projectId);
  if (!organizationId) throw projectGone();
  return organizationId;
}

export const otlpGrpcHandlers: OtlpGrpcDeps['handlers'] = {
  async logs(message, identity) {
    const organizationId = await organizationOf(identity);
    const request = decode(decodeOtlpLogsProtobuf, message);
    const { rejected, errorMessage } = await ingestOtlpLogs(request, identity.projectId, organizationId);
    return respond(
      collector.logs.v1.ExportLogsServiceResponse,
      { rejectedLogRecords: rejected, errorMessage } as { errorMessage: string },
      rejected
    );
  },

  async traces(message, identity) {
    const project = await getIngestProject(identity.projectId, Date.now(), identity.organizationId).catch(
      (err: unknown) => {
        throw asIngestError(err);
      }
    );
    if (!project) throw projectGone();
    const request = decode(decodeOtlpTracesProtobuf, message);
    const { partialSuccess } = await ingestOtlpTraces(request, identity.projectId, project);
    return respond(collector.trace.v1.ExportTraceServiceResponse, partialSuccess, partialSuccess.rejectedSpans);
  },

  async metrics(message, identity) {
    const organizationId = await organizationOf(identity);
    const request = decode(decodeOtlpMetricsProtobuf, message);
    const { rejected, errorMessage } = await ingestOtlpMetrics(request, identity.projectId, organizationId);
    return respond(
      collector.metrics.v1.ExportMetricsServiceResponse,
      { rejectedDataPoints: rejected, errorMessage } as { errorMessage: string },
      rejected
    );
  },
};
