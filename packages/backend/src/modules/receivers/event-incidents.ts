/** What a receiver event does to incidents, kept apart from how its logs are stored. */
import { openOrUpdateExternal } from '../incidents/external.js';
import type { ExternalIncidentMessage } from './adapters/types.js';

/** For how long a database that does not answer keeps the event pending, like the logs. */
const GIVE_UP_AFTER_MS = 3 * 24 * 60 * 60_000;
/** Postgres: connection, shutdown, resources, deadlock, lock timeout. */
const PASSING_PG_CODE = /^(08|53|57)|^(40001|40P01|55P03)$/;
const PASSING_SOCKET = /^E(CONNREFUSED|CONNRESET|TIMEDOUT|PIPE|AI_AGAIN|NOTFOUND|HOSTUNREACH|NETUNREACH)$/;

export function passingError(err: unknown): boolean {
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code === 'string' && (PASSING_PG_CODE.test(code) || PASSING_SOCKET.test(code))) return true;
  return typeof message === 'string' && /connection (terminated|timeout)|timeout exceeded when trying to connect/i.test(message);
}

/**
 * Applies the messages of one event; doing it twice changes nothing. Returns
 * undefined when done, 'again' when the event has to stay pending, and
 * otherwise why it failed.
 */
export async function deliverIncidents(
  event: { id: string; receivedAt: Date },
  messages: ExternalIncidentMessage[]
): Promise<'again' | { error: string } | undefined> {
  try {
    for (const message of messages) {
      await openOrUpdateExternal({ ...message, receiverId: event.id, receivedAt: event.receivedAt });
    }
    return undefined;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error('[ReceiverEvent] incidents not updated:', reason);
    if (passingError(err) && Date.now() - event.receivedAt.getTime() < GIVE_UP_AFTER_MS) return 'again';
    return { error: `incidents not updated: ${reason}` };
  }
}
