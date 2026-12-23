import { describe, it, expect } from 'vitest';
import * as grpc from '@grpc/grpc-js';
import { GrpcStatusError, toGrpcStatus } from '../../../../modules/otlp/grpc/status.js';
import { StorageUnavailableError } from '../../../../modules/ingestion/storage-write.js';
import { CapabilityError, QuotaExceededError } from '../../../../capabilities/errors.js';
import { HookExecutionError, HookRejectionError } from '../../../../hooks/errors.js';
import { retrySecondsOf } from './client.js';

const map = (error: unknown) => {
  const status = toGrpcStatus(error);
  return { code: status.code, retry: retrySecondsOf(status.metadata), details: status.details };
};

describe('gRPC status of an ingestion error', () => {
  it('asks for a retry when nothing could be stored', () => {
    expect(map(new StorageUnavailableError())).toEqual({
      code: grpc.status.UNAVAILABLE, retry: 5, details: 'temporary ingestion failure',
    });
  });

  it('gives no RetryInfo on a used up quota, so the client does not insist', () => {
    const error = new QuotaExceededError('capability.x.exceeded', 'Usage quota exceeded', 'ingestion.max_bytes_monthly');
    expect(map(error)).toEqual({ code: grpc.status.RESOURCE_EXHAUSTED, retry: null, details: 'Usage quota exceeded' });
  });

  it('keeps the data of a sender a hook slows down', () => {
    expect(map(new HookRejectionError('slow.down', 'Too fast', 429))).toMatchObject({
      code: grpc.status.RESOURCE_EXHAUSTED, retry: 5,
    });
  });

  it('answers the other refusals as the HTTP routes do', () => {
    expect(map(new CapabilityError('org.paused', 'Paused', 'ingestion.max_bytes_monthly')).code).toBe(grpc.status.PERMISSION_DENIED);
    expect(map(new HookRejectionError('nope', 'No', 403)).code).toBe(grpc.status.PERMISSION_DENIED);
    expect(map(new HookRejectionError('nope', 'No', 401)).code).toBe(grpc.status.UNAUTHENTICATED);
    expect(map(new HookRejectionError('nope', 'No', 422)).code).toBe(grpc.status.INVALID_ARGUMENT);
    expect(map(new Error('cannot read this')).code).toBe(grpc.status.INVALID_ARGUMENT);
  });

  it('never leaks a server failure and asks for a retry', () => {
    const status = map(new HookExecutionError('beforeIngest', new Error('secret')));
    expect(status).toEqual({ code: grpc.status.UNAVAILABLE, retry: 5, details: 'temporary ingestion failure' });
  });

  it('passes its own errors through and cuts long messages', () => {
    expect(map(new GrpcStatusError(grpc.status.UNAUTHENTICATED, 'Invalid API key')).code).toBe(grpc.status.UNAUTHENTICATED);
    expect(map(new Error('x'.repeat(10_000))).details.length).toBeLessThanOrEqual(512);
  });
});
