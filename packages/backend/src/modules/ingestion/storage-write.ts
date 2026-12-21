import { isWriteFailed, type IngestResult, type UnstoredRow } from '@logtide/reservoir';
import { metering } from '../metering/index.js';

/**
 * Seconds a sender is asked to wait. Short on purpose: OpenTelemetry SDKs give
 * up at once on a wait longer than their export timeout (10 s by default),
 * and the LogTide SDKs wait this long between their few attempts.
 */
export const RETRY_AFTER_SECONDS = 5;

/**
 * The data could not be stored and may be sent again: nothing of it was
 * confirmed. Every route answers 503 with Retry-After; a gRPC service would
 * answer UNAVAILABLE.
 */
export class StorageUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = 'storage.unavailable';
  readonly retryAfterSeconds = RETRY_AFTER_SECONDS;

  /** Without the cause: loggers print it, and a database error can quote a row. */
  constructor() {
    super('The data could not be stored, send it again later');
    this.name = 'StorageUnavailableError';
  }
}

/**
 * The error of a failed ingestion as the sender must see it. The ones that
 * carry a status are decisions (quota, hook, paused organization). Any other
 * is something of ours that broke, such as a database read: never the fault
 * of the data, which must not be dropped for it.
 */
export function asIngestError(err: unknown): Error {
  if (err instanceof Error && typeof (err as { statusCode?: unknown }).statusCode === 'number') return err;
  const { code, stack } = (err ?? {}) as { code?: unknown; stack?: string };
  console.error('[Ingestion] Failed:', code ?? stack ?? String(err));
  return new StorageUnavailableError();
}

export interface WriteScope {
  /** traces: the summaries of spans that are stored. */
  signal: 'logs' | 'spans' | 'metrics' | 'traces';
  organizationId: string | undefined;
  projectId: string;
}

/**
 * Why records are not stored. unavailable: the sender was asked for them
 * again. refused: no storage can hold them. id_taken: a span with the time and
 * id of one of another project. partial: the storage took the others.
 */
export type NotStoredReason = 'unavailable' | 'refused' | 'id_taken' | 'partial';

/** Counts records that are not stored (not billed, shown to the admins). */
export function recordNotStored({ signal, organizationId, projectId }: WriteScope, quantity: number, reason: NotStoredReason): void {
  if (quantity === 0) return;
  console.error(`[Storage] ${quantity} ${signal} not stored (${reason}), project ${projectId}`);
  if (!organizationId) return;
  metering.record({
    type: 'ingestion.storage_failed',
    quantity,
    organizationId,
    projectId,
    metadata: { signal, reason },
  });
}

/**
 * Runs something that comes after a successful write. The records are stored
 * and the sender has to hear so: an error here is only logged.
 */
export function afterWrite(what: string, work: () => void): void {
  try {
    work();
  } catch (err) {
    // Without the message, which can quote a record.
    console.error(`[Ingestion] ${what} failed after the write:`, err instanceof Error ? err.name : typeof err);
  }
}

/**
 * Makes a write and reads its result, which engines use to report a failure
 * they do not throw. Returns it when every row is stored or listed in
 * `unstored`; throws StorageUnavailableError when the whole batch has to be
 * sent again. What is not stored is counted either way.
 */
export async function writeToStorage<T extends IngestResult>(
  total: number,
  scope: WriteScope,
  write: () => Promise<T>
): Promise<T & { unstored: UnstoredRow[] }> {

  let result: T;
  try {
    result = await write();
  } catch (err) {
    logCause((err as { code?: unknown } | null)?.code, err instanceof Error ? err.message : String(err));
    recordNotStored(scope, total, 'unavailable');
    throw new StorageUnavailableError();
  }
  if (isWriteFailed(result)) {
    const { code, error } = result.errors?.[0] ?? {};
    logCause(code, error);
    recordNotStored(scope, total, 'unavailable');
    throw new StorageUnavailableError();
  }

  const unstored = result.unstored ?? [];
  const taken = unstored.filter((row) => row.reason === 'id_taken').length;
  const refused = unstored.filter((row) => row.refused).length - taken;
  recordNotStored(scope, refused, 'refused');
  recordNotStored(scope, taken, 'id_taken');
  recordNotStored(scope, unstored.length - refused - taken, 'partial');
  return { ...result, unstored };
}

/** The message of a database error can quote a row, so it is logged only for errors without a code: lost connections. */
function logCause(code: unknown, message: string | undefined): void {
  console.error('[Storage] Write failed:', code ?? message ?? 'unknown error');
}
