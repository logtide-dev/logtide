/**
 * A live stream is checked at its start and again while it runs: every minute,
 * and at once when this process removes a membership of its reader.
 */
import { EventEmitter } from 'node:events';
import { db } from '../../database/index.js';
import { settingsService } from '../settings/service.js';

export const ACCESS_CHECK_MS = 60_000;
export const ACCESS_REMOVED = 'Access to this project was removed.';
/** Checks that failed one after the other before the stream is ended. */
const FAILURES_BEFORE_END = 3;

const bus = new EventEmitter();
bus.setMaxListeners(0);

/** To call once a membership row is gone. */
export function membershipRemoved(userId: string): void {
  bus.emit(userId);
}

/** True while the account exists and is not disabled. */
export async function isActiveUser(userId: string): Promise<boolean> {
  const user = await db.selectFrom('users').select('disabled').where('id', '=', userId).executeTakeFirst();
  return !!user && !user.disabled;
}

/** True while the API key of the project exists and is not revoked. */
export async function isActiveApiKey(apiKeyId: string, projectId: string): Promise<boolean> {
  const key = await db
    .selectFrom('api_keys')
    .select('revoked')
    .where('id', '=', apiKeyId)
    .where('project_id', '=', projectId)
    .executeTakeFirst();
  return !!key && !key.revoked;
}

/**
 * The same for a stream of no user: its API key, or, with no key either, the
 * instance still being one without accounts.
 */
export async function isActiveCaller(apiKeyId: string | undefined, projectId: string): Promise<boolean> {
  if (apiKeyId) return isActiveApiKey(apiKeyId, projectId);
  return (await settingsService.getAuthMode()) === 'none';
}

export interface AccessWatch {
  /** The reader, whose removals are checked at once. Absent for an API key. */
  userId?: string;
  stillAllowed: () => Promise<boolean>;
  /** Ends the stream. Called once. */
  revoke: () => void;
  everyMs?: number;
}

/** Returns the function that stops watching, to call when the stream closes. */
export function watchAccess({ userId, stillAllowed, revoke, everyMs = ACCESS_CHECK_MS }: AccessWatch): () => void {
  let stopped = false;
  let running = false;
  let again = false;
  let failures = 0;

  const stop = () => {
    stopped = true;
    clearInterval(timer);
    if (userId) bus.off(userId, check);
  };

  async function check(): Promise<void> {
    if (running) {
      again = true;
      return;
    }
    running = true;
    let allowed = true;
    try {
      allowed = await stillAllowed();
      failures = 0;
    } catch (error) {
      console.error('[Streaming] Access check failed:', error);
      allowed = ++failures < FAILURES_BEFORE_END;
    }
    running = false;
    if (stopped) return;
    if (!allowed) {
      stop();
      revoke();
    } else if (again) {
      again = false;
      await check();
    }
  }

  const timer = setInterval(() => void check(), everyMs);
  if (userId) bus.on(userId, check);
  return stop;
}
