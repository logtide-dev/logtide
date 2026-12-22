/**
 * The queue retries at once, which does not outlast a database restart: a job
 * that could not store or tell is queued again with a growing wait.
 */
import { createQueue } from '../connection.js';

const RETRY_AFTER_MS = 60_000;
const MAX_RETRY_AFTER_MS = 30 * 60_000;
export const MAX_RETRIES = 50;

/**
 * Queues `data` again as the `count`-th retry. Throws `cause` when the project
 * or organization is gone (nothing left to protect) or the tries are spent, and
 * whatever the queue says when even this cannot be queued.
 */
export async function retryLater(
  queue: string,
  name: string,
  data: object,
  count: number,
  cause: unknown,
): Promise<void> {
  const orphan = (cause as { code?: string } | null)?.code === '23503';
  if (orphan || count > MAX_RETRIES) throw cause;
  await createQueue(queue).add(name, data, { delay: Math.min(RETRY_AFTER_MS * count, MAX_RETRY_AFTER_MS) });
}
