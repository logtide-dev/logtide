/**
 * Inbound receiver event processing (#155). The public endpoint stores the raw
 * payload and enqueues this job; here the adapter normalizes it and the result
 * goes through the normal ingestion pipeline (PII masking, quotas, Sigma).
 * Failures are recorded on the event row for the UI.
 *
 * The sender got its 202 already, so an event is only done when its row says
 * so. Whatever goes wrong before that (the database down, the storage not
 * available, the queue losing the job, the process stopping) leaves it
 * pending, and sweepReceiverEvents takes it up again.
 */
import { createHash } from 'node:crypto';
import { logSchema, type LogInput } from '@logtide/shared';
import { context } from '@logtide/shared/context';
import { reservoir } from '../../database/reservoir.js';
import type { IJob } from '../abstractions/types.js';
import { receiversService, ReceiversService, type EventWithReceiver } from '../../modules/receivers/service.js';
import { getAdapter, type AdapterResult } from '../../modules/receivers/adapters/index.js';
import { ingestionService, type IngestResult } from '../../modules/ingestion/service.js';
import { StorageUnavailableError } from '../../modules/ingestion/storage-write.js';
import { deliverIncidents } from '../../modules/receivers/event-incidents.js';
import { deliverDetections } from '../../modules/receivers/event-detections.js';

export const RECEIVER_EVENTS_QUEUE = 'receiver-events';

/** Waits after an attempt that found the storage not available; the last one repeats. */
const RETRY_DELAYS_MS = [30_000, 120_000, 600_000];
/** An attempt with no outcome after this long belonged to a process that stopped or lost the database. */
const ATTEMPT_LEASE_MS = 5 * 60_000;
/** An event with no attempt after this long lost its job, or the job is late: the two cannot both take it. */
const JOB_GRACE_MS = 60_000;
/** For how long the storage is tried. The payload stays on the failed event. */
const GIVE_UP_AFTER_MS = 3 * 24 * 60 * 60_000;
const SWEEP_LIMIT = 500;
/** The storage is not there: the other events can wait for the next sweep. */
const SWEEP_MAX_UNAVAILABLE = 3;

export interface ReceiverEventJobData {
  eventId: string;
}

/**
 * The note of an attempt, kept in the `error` of a pending event, where the UI
 * shows it. It is also how one process takes an event: see notePending.
 */
interface AttemptNote {
  attempt: number;
  at: number;
  running: boolean;
}

const formatNote = ({ attempt, at, running }: AttemptNote): string =>
  `Attempt ${attempt} at ${new Date(at).toISOString()}: ${running ? 'in progress' : 'the storage is not available, it is tried again later'}`;

function parseNote(text: string | null): AttemptNote | null {
  const match = /^Attempt (\d+) at (\S+): (in progress)?/.exec(text ?? '');
  return match ? { attempt: Number(match[1]), at: Date.parse(match[2]), running: match[3] !== undefined } : null;
}

function isDue(event: { error: string | null; receivedAt: Date }, now: number): boolean {
  const note = parseNote(event.error);
  if (!note) return now - event.receivedAt.getTime() >= JOB_GRACE_MS;
  if (note.running) return now - note.at >= ATTEMPT_LEASE_MS;
  return now - note.at >= RETRY_DELAYS_MS[Math.min(note.attempt, RETRY_DELAYS_MS.length) - 1];
}

/** The same id for the same log of the same event, so that a second attempt can tell what the first one stored. */
function logId(eventId: string, index: number): string {
  const hash = createHash('sha256').update(`${eventId}:${index}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export async function processReceiverEvent(job: IJob<ReceiverEventJobData>): Promise<void> {
  await processEvent(job.data.eventId);
}

/**
 * Takes up the pending events nobody is working on, oldest first. Runs
 * periodically in the worker; two workers sweeping at once share them out.
 */
export async function sweepReceiverEvents(now = Date.now()): Promise<number> {
  let taken = 0;
  let unavailable = 0;
  for (const event of await receiversService.listPendingEvents(SWEEP_LIMIT)) {
    if (!isDue(event, now)) continue;
    const outcome = await processEvent(event.id).catch((err: unknown) => {
      console.error(`[ReceiverEvent] event ${event.id} left pending:`, err instanceof Error ? err.name : err);
      return 'unavailable' as const;
    });
    if (outcome !== 'skipped') taken++;
    if (outcome === 'unavailable' && ++unavailable >= SWEEP_MAX_UNAVAILABLE) break;
  }
  return taken;
}

async function processEvent(eventId: string): Promise<'done' | 'skipped' | 'unavailable'> {
  const event = await receiversService.getEventWithReceiver(eventId);
  if (!event) {
    console.warn(`[ReceiverEvent] event ${eventId} not found, skipping`);
    return 'skipped';
  }
  if (event.status !== 'pending') {
    return 'skipped'; // idempotent: already terminal
  }
  const previous = parseNote(event.error);
  if (previous?.running && Date.now() - previous.at < ATTEMPT_LEASE_MS) return 'skipped';
  const current = { attempt: (previous?.attempt ?? 0) + 1, at: Date.now(), running: true };
  if (!(await receiversService.notePending(event.eventId, event.error, formatNote(current)))) return 'skipped';

  const outcome = await runAttempt(event, current.attempt);
  if (outcome === null) {
    // Without the database the note stays as it is, and its lease ends.
    await receiversService.notePending(event.eventId, formatNote(current), formatNote({ ...current, at: Date.now(), running: false }));
    return 'unavailable';
  }
  await receiversService.completeEvent(event.eventId, outcome);
  await finalize(event.id);
  return 'done';
}

type Outcome = Parameters<ReceiversService['completeEvent']>[1];

/** What becomes of the event, null when it has to be tried again: the storage was not available. */
async function runAttempt(event: EventWithReceiver, attempt: number): Promise<Outcome | null> {
  let result: AdapterResult;
  try {
    const adapter = getAdapter(event.adapterType);
    result = adapter(event.rawPayload, {
      id: event.id,
      name: event.name,
      adapterType: event.adapterType,
      fieldMapping: event.fieldMapping,
      incidentSettings: event.incidentSettings,
      minLevel: event.minLevel,
      receivedAt: event.receivedAt,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { status: 'failed', error: `adapter error: ${message}` };
  }

  if (result.kind === 'skipped') return { status: 'skipped', error: result.reason };

  // Before the logs: an alert about a storage that is down still opens its incident.
  if (result.incidents) {
    const delivered = await deliverIncidents(event, result.incidents);
    if (delivered === 'again') return null;
    if (delivered) return { status: 'failed', error: delivered.error };
    if (result.logs.length === 0) return { status: 'processed' };
  }

  const valid: LogInput[] = [];
  const invalid: string[] = [];
  for (const log of result.logs) {
    const parsed = logSchema.safeParse(log);
    if (parsed.success) valid.push(parsed.data);
    else invalid.push(parsed.error.issues.map((e) => e.message).join('; '));
  }

  if (valid.length === 0) {
    return {
      status: 'failed',
      normalized: result.logs,
      error: `adapter produced no valid logs: ${invalid.join(' | ')}`,
    };
  }

  try {
    const ids = valid.map((_, i) => logId(event.eventId, i));
    const stored = attempt > 1 ? await findStored(ids, event.projectId) : new Map<string, LogInput>();
    const missing = valid.map((_, i) => i).filter((i) => !stored.has(ids[i]));
    const { received, rejected } = missing.length === 0
      ? { received: 0, rejected: [] }
      : await ingest(event, missing.map((i) => valid[i]), missing.map((i) => ids[i]));

    // After the logs, which masking has changed by now: a second run stores nothing twice.
    if (result.detections?.length) {
      const delivered = await deliverDetections(
        event,
        result.detections,
        valid.map((log, i) => ({ ...(stored.get(ids[i]) ?? log), id: ids[i] }))
      );
      if (delivered === 'again') return null;
      if (delivered) return { status: 'failed', normalized: valid, error: delivered.error };
    }

    if (received + stored.size === 0) {
      const reasons = rejected.map((r) => r.reason).join('; ');
      return { status: 'failed', normalized: valid, error: `all logs rejected by ingestion: ${reasons}` };
    }
    return {
      status: 'processed',
      // Masking changed the ones just stored in place; the others are shown as they were stored.
      normalized: valid.map((log, i) => stored.get(ids[i]) ?? log),
      error: rejected.length > 0 ? `${rejected.length} of ${result.logs.length} logs rejected` : null,
    };
  } catch (err) {
    if (err instanceof StorageUnavailableError) {
      if (Date.now() - event.receivedAt.getTime() < GIVE_UP_AFTER_MS) return null;
      return { status: 'failed', normalized: valid, error: 'the storage was not available for 3 days' };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { status: 'failed', normalized: valid, error: `ingestion failed: ${message}` };
  }
}

function ingest(event: EventWithReceiver, logs: LogInput[], ids: string[]): Promise<IngestResult> {
  return context.runAsSystem('receiver-event', () =>
    context.with({ organizationId: event.organizationId, projectId: event.projectId }, () =>
      ingestionService.ingestLogs(logs, event.projectId, { ids })
    )
  );
}

/** The logs an earlier attempt stored before it could say so, by id. */
async function findStored(ids: string[], projectId: string): Promise<Map<string, LogInput>> {
  try {
    const logs = await reservoir.getByIds({ ids, projectId });
    return new Map(
      logs.map(({ id, time, service, level, message, metadata }) => [id, { time: time.toISOString(), service, level, message, metadata }])
    );
  } catch {
    throw new StorageUnavailableError();
  }
}

/** Housekeeping of a finished event: a failure must not bring it back. */
async function finalize(receiverId: string): Promise<void> {
  try {
    await receiversService.touchLastReceived(receiverId);
    await receiversService.pruneEvents(receiverId, ReceiversService.MAX_EVENTS_PER_RECEIVER);
  } catch (err) {
    console.error('[ReceiverEvent] could not update the receiver:', err instanceof Error ? err.name : err);
  }
}
