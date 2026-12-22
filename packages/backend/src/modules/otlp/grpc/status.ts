/**
 * The answer to a failed export over gRPC, matching what the HTTP routes answer.
 *
 * A client retries UNAVAILABLE, drops the data on the other codes used here, and
 * retries RESOURCE_EXHAUSTED only when the status carries a RetryInfo.
 *
 * @see https://opentelemetry.io/docs/specs/otlp/#failures
 */
import * as grpc from '@grpc/grpc-js';
import protobuf from 'protobufjs/minimal.js';
import { RETRY_AFTER_SECONDS, StorageUnavailableError } from '../../ingestion/storage-write.js';
import { CapabilityError, QuotaExceededError } from '../../../capabilities/errors.js';

const MAX_MESSAGE_LENGTH = 512;
const TEMPORARY = 'temporary ingestion failure';
const RETRY_INFO_TYPE = 'type.googleapis.com/google.rpc.RetryInfo';

export class GrpcStatusError extends Error {
  constructor(
    readonly grpcCode: grpc.status,
    message: string,
    /** Sent as RetryInfo: the same data is worth sending again after this. */
    readonly retryDelaySeconds?: number
  ) {
    super(message);
    this.name = 'GrpcStatusError';
  }
}

export interface GrpcStatus {
  code: grpc.status;
  details: string;
  metadata: grpc.Metadata;
}

/** grpc-status-details-bin: a google.rpc.Status holding one google.rpc.RetryInfo. */
function retryDetails(code: grpc.status, message: string, seconds: number): Buffer {
  const duration = protobuf.Writer.create().uint32(8).int64(seconds).finish();
  const retryInfo = protobuf.Writer.create().uint32(10).bytes(duration).finish();
  const any = protobuf.Writer.create().uint32(10).string(RETRY_INFO_TYPE).uint32(18).bytes(retryInfo).finish();
  const status = protobuf.Writer.create().uint32(8).int32(code).uint32(18).string(message).uint32(26).bytes(any).finish();
  return Buffer.from(status);
}

function status(code: grpc.status, message: string, retrySeconds?: number): GrpcStatus {
  const details = message.slice(0, MAX_MESSAGE_LENGTH);
  const metadata = new grpc.Metadata();
  if (retrySeconds !== undefined) {
    metadata.set('grpc-status-details-bin', retryDetails(code, details, retrySeconds));
  }
  return { code, details, metadata };
}

export function toGrpcStatus(error: unknown): GrpcStatus {
  if (error instanceof GrpcStatusError) {
    return status(error.grpcCode, error.message, error.retryDelaySeconds);
  }
  if (error instanceof StorageUnavailableError) {
    return status(grpc.status.UNAVAILABLE, TEMPORARY, error.retryAfterSeconds);
  }

  const message = error instanceof Error ? error.message : 'Unknown error';
  const httpStatus = (error as { statusCode?: unknown } | null)?.statusCode;
  // A used up quota does not come back by insisting.
  if (error instanceof QuotaExceededError) return status(grpc.status.RESOURCE_EXHAUSTED, message);
  if (error instanceof CapabilityError) return status(grpc.status.PERMISSION_DENIED, message);

  if (typeof httpStatus === 'number') {
    if (httpStatus >= 500) return status(grpc.status.UNAVAILABLE, TEMPORARY, RETRY_AFTER_SECONDS);
    // A hook that slows a sender down: over HTTP a 429 is sent again, so here too.
    if (httpStatus === 429) return status(grpc.status.RESOURCE_EXHAUSTED, message, RETRY_AFTER_SECONDS);
    if (httpStatus === 401) return status(grpc.status.UNAUTHENTICATED, message);
    if (httpStatus === 403) return status(grpc.status.PERMISSION_DENIED, message);
  }
  // As the HTTP routes: what is left is data that cannot be read.
  return status(grpc.status.INVALID_ARGUMENT, message);
}
