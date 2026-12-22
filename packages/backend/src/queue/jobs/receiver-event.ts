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
import { receiversService, ReceiversService, type EventWithReceiver, type PendingEvent } from '../../modules/receivers/service.js';
import { getAdapter, type AdapterResult } from '../../modules/receivers/adapters/index.js';
import { ingestionService, type IngestResult } from '../../modules/ingestion/service.js';
import { StorageUnavailableError } from '../../modules/ingestion/storage-write.js';
import { deliverIncidents } from '../../modules/receivers/event-incidents.js';
import { deliverDetections } from '../../modules/receivers/event-detections.js';
import { wazuhIdentity } from '../../modules/receivers/adapters/wazuh.js';

export const RECEIVER_EVENTS_QUEUE = 'receiver-events';

/** Waits after an attempt that found the storage not available; the last one repeats. */
const RETRY_DELAYS_MS = [30_000, 120_000, 600_000];
/** An attempt with no outcome after this long belonged to a process that stopped or lost the database. */
const ATTEMPT_LEASE_MS = 5 * 60_000;
/** An event with no attempt after this long lost its job, or the job is late: the two cannot both take it. */
const JOB_GRACE_MS = 60_000;
/** For how long the storage is tried. The payload stays on the failed event. */
const GIVE_UP_AFTER_MS = 3 * 24 * 60 * 60_000;
/** Events a sweep reads at a time. */
const SWEEP_LIMIT = 1_000;
/** Receivers drained side by side. */
const SWEEP_CONCURRENCY = 8;
/** Events of a receiver written together: a write can wait seconds for its flush. Payloads are up to 256 KB. */
const GROUP_SIZE = 50;
/** The storage is not there: the other receivers can wait for the next sweep. */
const SWEEP_MAX_UNAVAILABLE = 3;
/** How far around their own time the logs of an earlier attempt are looked for. */
const STORED_WITHIN_MS = 60 * 60_000;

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
  /** Waits for an earlier copy of the same message, not for the storage. */
  copy?: boolean;
}

const formatNote = ({ attempt, at, running, copy }: AttemptNote): string =>
  `Attempt ${attempt} at ${new Date(at).toISOString()}: ${
    running
      ? 'in progress'
      : copy
        ? 'another copy of this alert is being stored, it is checked again later'
        : 'the storage is not available, it is tried again later'
  }`;

function parseNote(text: string | null): AttemptNote | null {
  const match = /^Attempt (\d+) at (\S+): (in progress)?/.exec(text ?? '');
  return match ? { attempt: Number(match[1]), at: Date.parse(match[2]), running: match[3] !== undefined } : null;
}

/** Whether a sweep can take the event. `ignoreWait`: the storage is known to be back. */
function isDue(event: { error: string | null; receivedAt: Date }, now: number, ignoreWait: boolean): boolean {
  const note = parseNote(event.error);
  if (!note) return now - event.receivedAt.getTime() >= JOB_GRACE_MS;
  if (note.running) return now - note.at >= ATTEMPT_LEASE_MS;
  return ignoreWait || now - note.at >= RETRY_DELAYS_MS[Math.min(note.attempt, RETRY_DELAYS_MS.length) - 1];
}

/** The same id for the same log of the same event, so that a second attempt can tell what the first one stored. */
function logId(eventId: string, index: number): string {
  const hash = createHash('sha256').update(`${eventId}:${index}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export async function processReceiverEvent(job: IJob<ReceiverEventJobData>): Promise<void> {
  await processEvents([job.data.eventId]);
}

/**
 * Takes up the pending events nobody is working on. The receivers are drained
 * side by side, the events of each in the order they came. Runs periodically
 * in the worker; two workers sweeping at once share the events out.
 *
 * The oldest event is always tried: it tells whether the storage is back, and
 * then the others do not wait for their time.
 */
export async function sweepReceiverEvents(now = Date.now()): Promise<number> {
  let taken = 0;
  let unavailable = 0;
  let back = false;

  /** False when nothing went through: the storage is not there, or not for these. */
  const attempt = async (ids: string[]): Promise<boolean> => {
    const { done, waiting } = await processEvents(ids).catch((err: unknown) => {
      console.error(`[ReceiverEvent] ${ids.length} event(s) left pending:`, err instanceof Error ? err.name : err);
      return { done: 0, waiting: ids.length };
    });
    taken += done + waiting;
    if (done > 0) back = true;
    else if (waiting > 0) unavailable++;
    return done > 0 || waiting === 0;
  };

  const drain = async (events: PendingEvent[]): Promise<void> => {
    let rest = events;
    while (back || unavailable < SWEEP_MAX_UNAVAILABLE) {
      const group = rest.filter((event) => isDue(event, now, back)).slice(0, GROUP_SIZE);
      if (group.length === 0) return;
      rest = rest.filter((event) => !group.includes(event));
      if (!(await attempt(group.map((event) => event.id)))) return;
    }
  };

  let events = await receiversService.listPendingEvents(SWEEP_LIMIT);
  const oldest = events.find((event) => isDue(event, now, true));
  if (oldest && !isDue(oldest, now, false)) await attempt([oldest.id]);

  for (;;) {
    const byReceiver = new Map<string, PendingEvent[]>();
    for (const event of events) {
      const own = byReceiver.get(event.receiverId);
      if (own) own.push(event);
      else byReceiver.set(event.receiverId, [event]);
    }
    const queues = [...byReceiver.values()];
    await Promise.all(
      Array.from({ length: SWEEP_CONCURRENCY }, async () => {
        for (let own = queues.shift(); own; own = queues.shift()) await drain(own);
      })
    );
    // Another page only when this one was full, and moved.
    if (events.length < SWEEP_LIMIT || !back) return taken;
    const next = await receiversService.listPendingEvents(SWEEP_LIMIT);
    if (next[0]?.id === events[0].id) return taken;
    events = next;
  }
}

/** An event this process took, with what its adapter made of it. */
interface Attempt {
  event: EventWithReceiver;
  note: AttemptNote;
  logs: LogInput[];
  ids: string[];
  /** Logs of the adapter that are not valid. */
  invalid: number;
  /** Of a message its sender can post twice: the second one finds what the first stored. */
  identity?: string;
  /** Left for later: an earlier copy of its message goes first. */
  deferred?: boolean;
  /** Known before anything is written. */
  outcome?: Outcome;
  /** What the adapter made besides logs. */
  extra?: Pick<Extract<AdapterResult, { kind: 'logs' }>, 'incidents' | 'detections'>;
}

/**
 * Incidents and detections of an event, after its logs. Both can be applied
 * twice. An event they could not be applied to stays pending.
 */
async function deliver(attempt: Attempt): Promise<void> {
  const { event, extra } = attempt;
  if (!extra) return;
  const settle = (delivered: 'again' | { error: string } | undefined) => {
    if (delivered === 'again') attempt.outcome = undefined;
    // An event whose logs still wait stays pending: it gets its error once they are stored.
    else if (delivered && attempt.outcome) {
      attempt.outcome = { status: 'failed', normalized: attempt.outcome.normalized, error: delivered.error };
    }
  };
  // Also when the logs wait: an alert about a storage that is down still opens its incident.
  if (extra.incidents) settle(await deliverIncidents(event, extra.incidents));
  // Detections take the logs as they are stored, masked.
  if (extra.detections?.length && attempt.outcome?.status === 'processed') {
    const stored = (attempt.outcome.normalized ?? []) as LogInput[];
    const logs = stored.map((log, i) => ({ ...log, id: attempt.ids[i] }));
    settle(await deliverDetections({ ...event, identity: attempt.identity }, extra.detections, logs));
  }
}

/** Events of one receiver, written together in this order. */
async function processEvents(eventIds: string[]): Promise<{ done: number; waiting: number }> {
  const attempts: Attempt[] = [];
  for (const eventId of eventIds) {
    const event = await receiversService.getEventWithReceiver(eventId);
    if (!event) {
      console.warn(`[ReceiverEvent] event ${eventId} not found, skipping`);
      continue;
    }
    if (event.status !== 'pending') continue; // idempotent: already terminal
    const previous = parseNote(event.error);
    if (previous?.running && Date.now() - previous.at < ATTEMPT_LEASE_MS) continue;
    const note = { attempt: (previous?.attempt ?? 0) + 1, at: Date.now(), running: true };
    if (await receiversService.notePending(event.eventId, event.error, formatNote(note))) attempts.push(prepare(event, note));
  }

  // Only the first of the copies of a message writes, so that two never write at once.
  for (const attempt of attempts) {
    if (!attempt.identity || attempt.outcome) continue;
    attempt.deferred = await receiversService.hasEarlierCopy(attempt.event, eventIds);
  }
  const own = attempts.filter((attempt) => !attempt.deferred);
  await write(own.filter((attempt) => !attempt.outcome));
  for (const attempt of own) await deliver(attempt);

  const done = own.filter((attempt) => attempt.outcome);
  const waiting = own.filter((attempt) => !attempt.outcome);
  for (const { event, note, deferred } of attempts.filter((attempt) => !attempt.outcome)) {
    // Without the database the note stays as it is, and its lease ends.
    const left = { ...note, at: Date.now(), running: false, copy: deferred };
    await receiversService.notePending(event.eventId, formatNote(note), formatNote(left));
  }
  for (const { event, outcome } of done) await receiversService.completeEvent(event.eventId, outcome!);
  for (const receiverId of new Set(done.map(({ event }) => event.id))) await finalize(receiverId);
  return { done: done.length, waiting: waiting.length };
}

type Outcome = Parameters<ReceiversService['completeEvent']>[1];

function prepare(event: EventWithReceiver, note: AttemptNote): Attempt {
  const attempt: Attempt = { event, note, logs: [], ids: [], invalid: 0 };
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
    return { ...attempt, outcome: { status: 'failed', error: `adapter error: ${message}` } };
  }

  if (result.kind === 'skipped') return { ...attempt, outcome: { status: 'skipped', error: result.reason } };
  attempt.extra = { incidents: result.incidents, detections: result.detections };
  if (result.logs.length === 0 && result.incidents) return { ...attempt, outcome: { status: 'processed' } };

  const logs: LogInput[] = [];
  const invalid: string[] = [];
  for (const log of result.logs) {
    const parsed = logSchema.safeParse(log);
    if (parsed.success) logs.push(parsed.data);
    else invalid.push(parsed.error.issues.map((e) => e.message).join('; '));
  }

  if (logs.length === 0) {
    return {
      ...attempt,
      outcome: { status: 'failed', normalized: result.logs, error: `adapter produced no valid logs: ${invalid.join(' | ')}` },
    };
  }
  const own = event.adapterType === 'wazuh' ? wazuhIdentity(event.rawPayload) : null;
  const identity = own === null ? undefined : `${event.id}:${own}`;
  return { ...attempt, identity, logs, ids: logs.map((_, i) => logId(identity ?? event.eventId, i)), invalid: invalid.length };
}

/** Stores the logs of the events and sets their outcomes. An event has none when the storage was not available for it. */
async function write(attempts: Attempt[], mayBeThere = false): Promise<void> {
  if (attempts.length === 0) return;
  try {
    // Only logs that were tried before can be there: a write can go through and its answer be lost.
    const again = attempts
      .filter(({ note, identity }) => mayBeThere || note.attempt > 1 || identity)
      .flatMap(({ ids }) => ids);
    const stored = again.length > 0 ? await findStored(again, attempts) : new Map<string, LogInput>();
    const missing = attempts.flatMap((attempt) =>
      attempt.logs
        // A copy: masking works in place, and another try has to start from the clear text.
        .map((log, i) => ({ attempt, i, log: structuredClone(log), id: attempt.ids[i] }))
        .filter(({ id }) => !stored.has(id))
    );
    // Two copies of one message can drain together.
    const first = new Set<string>();
    const unique = missing.filter(({ id }) => !first.has(id) && !!first.add(id));
    const { received, rejected } = unique.length === 0
      ? { received: 0, rejected: [] }
      : await ingest(attempts[0].event, unique.map(({ log }) => log), unique.map(({ id }) => id));
    // Fewer than were sent: a hook dropped some, and only the storage tells which.
    const there = received + rejected.length === unique.length
      ? null
      : await findStored(attempts.flatMap(({ ids }) => ids), attempts);

    // The event shows its logs as they are stored, masked.
    const written = new Map(unique.map(({ id, log }) => [id, log]));
    for (const { attempt, i, id } of missing) attempt.logs[i] = written.get(id)!;
    const reasons = new Map<Attempt, string[]>();
    for (const { index, reason } of rejected) {
      const owner = index === null ? undefined : unique[index].attempt;
      if (owner) reasons.set(owner, [...(reasons.get(owner) ?? []), reason]);
    }
    for (const attempt of attempts) {
      const refused = reasons.get(attempt) ?? [];
      const lost = refused.length + attempt.invalid;
      const none = refused.length === attempt.logs.length || (there !== null && !attempt.ids.some((id) => there.has(id)));
      attempt.outcome = none
        ? { status: 'failed', normalized: attempt.logs, error: `all logs rejected by ingestion: ${refused.join('; ')}` }
        : {
            status: 'processed',
            normalized: attempt.logs.map((log, i) => stored.get(attempt.ids[i]) ?? log),
            error: lost > 0 ? `${lost} of ${attempt.logs.length + attempt.invalid} logs rejected` : null,
          };
    }
  } catch (err) {
    if (attempts.length > 1) {
      if (!(err instanceof StorageUnavailableError)) {
        // A refusal (a quota, a hook) can be about one of them: each hears its own.
        for (const attempt of attempts) await write([attempt], true);
        return;
      }
      // The storage is not there, or one of them breaks the write of all. When one
      // at an end goes in it is the second, and the others are tried in halves.
      const [first, final] = [attempts[0], attempts[attempts.length - 1]];
      await write([first], true);
      if (!first.outcome) await write([final], true);
      if (!first.outcome && !final.outcome) return;
      const rest = attempts.filter((attempt) => attempt !== first && !attempt.outcome);
      const half = Math.ceil(rest.length / 2);
      await write(rest.slice(0, half), true);
      await write(rest.slice(half), true);
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    for (const attempt of attempts) {
      if (!(err instanceof StorageUnavailableError)) {
        attempt.outcome = { status: 'failed', error: `ingestion failed: ${message}` };
      } else if (Date.now() - attempt.event.receivedAt.getTime() >= GIVE_UP_AFTER_MS) {
        attempt.outcome = { status: 'failed', error: 'the storage was not available for 3 days' };
      }
    }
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
async function findStored(ids: string[], attempts: Attempt[]): Promise<Map<string, LogInput>> {
  // Every attempt at a message makes its logs with the same times.
  const times = attempts.flatMap(({ logs }) => logs.map((log) => new Date(log.time).getTime()));
  const from = new Date(times.reduce((a, b) => Math.min(a, b)) - STORED_WITHIN_MS);
  const to = new Date(times.reduce((a, b) => Math.max(a, b)) + STORED_WITHIN_MS);
  try {
    const logs = await reservoir.getByIds({ ids, projectId: attempts[0].event.projectId, from, to });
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
