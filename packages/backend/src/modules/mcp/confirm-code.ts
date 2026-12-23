/**
 * Codes a person's agreement travels with: made with a draft, good for one use
 * within a quarter of an hour, by the same user, for exactly what was shown.
 *
 * Kept in the database like the stream tickets, and in their table, so that
 * they hold over several processes and need no Redis. Only a hash is stored.
 * Whatever goes wrong the code is not good, and a new draft is needed.
 */
import { createHash, randomBytes } from 'node:crypto';
import { db } from '../../database/index.js';

export const CONFIRM_TTL_MS = 15 * 60_000;

const rowOf = (code: string, userId: string, shown: unknown): string =>
  `confirm:${createHash('sha256').update(JSON.stringify([code, userId, shown])).digest('hex')}`;

export async function createConfirmCode(userId: string, shown: unknown): Promise<string> {
  const code = randomBytes(16).toString('hex');
  await db
    .insertInto('stream_tickets')
    .values({ ticket: rowOf(code, userId, shown), user_id: userId, expires_at: new Date(Date.now() + CONFIRM_TTL_MS) })
    .execute();
  try {
    await db.deleteFrom('stream_tickets').where('expires_at', '<', new Date()).execute();
  } catch {
    // Only tidying up.
  }
  return code;
}

/** Uses the code up. True once, and only for what was shown with it. */
export async function useConfirmCode(code: string, userId: string, shown: unknown): Promise<boolean> {
  const row = await db
    .deleteFrom('stream_tickets')
    .where('ticket', '=', rowOf(code, userId, shown))
    .where('user_id', '=', userId)
    .returning('expires_at')
    .executeTakeFirst();
  return !!row && new Date(row.expires_at) > new Date();
}
