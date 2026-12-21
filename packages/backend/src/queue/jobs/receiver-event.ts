/**
 * Inbound receiver event processing (#155). The public endpoint stores the raw
 * payload and enqueues this job; here the adapter normalizes it and the result
 * goes through the normal ingestion pipeline (PII masking, quotas, Sigma).
 * Failures are recorded on the event row for the UI. Only a storage that is not
 * available is tried again, later: the sender got its 202 already.
 */
import { logSchema, type LogInput } from '@logtide/shared';
import { context } from '@logtide/shared/context';
import type { IJob } from '../abstractions/types.js';
import { receiversService, ReceiversService } from '../../modules/receivers/service.js';
import { getAdapter, type AdapterResult } from '../../modules/receivers/adapters/index.js';
import { ingestionService } from '../../modules/ingestion/service.js';
import { StorageUnavailableError } from '../../modules/ingestion/storage-write.js';
import { createQueue } from '../connection.js';

export const RECEIVER_EVENTS_QUEUE = 'receiver-events';

/** Waits before attempts 2 to 6. */
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000, 3_600_000];

export interface ReceiverEventJobData {
  eventId: string;
  /** Left out for the first one. */
  attempt?: number;
}

export async function processReceiverEvent(job: IJob<ReceiverEventJobData>): Promise<void> {
  const event = await receiversService.getEventWithReceiver(job.data.eventId);
  if (!event) {
    console.warn(`[ReceiverEvent] event ${job.data.eventId} not found, skipping`);
    return;
  }
  if (event.status !== 'pending') {
    return; // idempotent: already terminal
  }

  let result: AdapterResult;
  try {
    const adapter = getAdapter(event.adapterType);
    result = adapter(event.rawPayload, {
      id: event.id,
      name: event.name,
      adapterType: event.adapterType,
      fieldMapping: event.fieldMapping,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await receiversService.completeEvent(event.eventId, {
      status: 'failed',
      error: `adapter error: ${message}`,
    });
    return;
  }

  if (result.kind === 'skipped') {
    await receiversService.completeEvent(event.eventId, {
      status: 'skipped',
      error: result.reason,
    });
    await finalize(event.id);
    return;
  }

  const valid: LogInput[] = [];
  const invalid: string[] = [];
  for (const log of result.logs) {
    const parsed = logSchema.safeParse(log);
    if (parsed.success) valid.push(parsed.data);
    else invalid.push(parsed.error.issues.map((e) => e.message).join('; '));
  }

  if (valid.length === 0) {
    await receiversService.completeEvent(event.eventId, {
      status: 'failed',
      normalized: result.logs,
      error: `adapter produced no valid logs: ${invalid.join(' | ')}`,
    });
    await finalize(event.id);
    return;
  }

  try {
    const ingestResult = await context.runAsSystem('receiver-event', () =>
      context.with(
        { organizationId: event.organizationId, projectId: event.projectId },
        () => ingestionService.ingestLogs(valid, event.projectId)
      )
    );

    if (ingestResult.received === 0) {
      const reasons = ingestResult.rejected.map((r) => r.reason).join('; ');
      await receiversService.completeEvent(event.eventId, {
        status: 'failed',
        normalized: valid,
        error: `all logs rejected by ingestion: ${reasons}`,
      });
    } else {
      const partial =
        ingestResult.rejected.length > 0
          ? `${ingestResult.rejected.length} of ${result.logs.length} logs rejected`
          : null;
      await receiversService.completeEvent(event.eventId, {
        status: 'processed',
        normalized: valid,
        error: partial,
      });
    }
  } catch (err) {
    const attempt = job.data.attempt ?? 1;
    if (err instanceof StorageUnavailableError && attempt <= RETRY_DELAYS_MS.length) {
      // Nothing was stored and the event stays pending.
      await createQueue<ReceiverEventJobData>(RECEIVER_EVENTS_QUEUE).add(
        'process',
        { eventId: event.eventId, attempt: attempt + 1 },
        { delay: RETRY_DELAYS_MS[attempt - 1], maxAttempts: 1 }
      );
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    await receiversService.completeEvent(event.eventId, {
      status: 'failed',
      normalized: valid,
      error: `ingestion failed: ${message}`,
    });
  }

  await finalize(event.id);
}

async function finalize(receiverId: string): Promise<void> {
  await receiversService.touchLastReceived(receiverId);
  await receiversService.pruneEvents(receiverId, ReceiversService.MAX_EVENTS_PER_RECEIVER);
}
